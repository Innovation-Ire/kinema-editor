// A video's files (source original and proxy review copy) and two of the three
// ways bytes arrive:
// - multipart: the browser/CLI PUTs parts straight to R2 with presigned URLs
//   (Workers cap request bodies at 100 MB); this router starts, signs, lists
//   (resume), completes and aborts, addressed by uploadId under /uploads.
// - PUT /videos/:videoId/files/:role: the body is the file (≤ 100 MB),
//   streamed straight into R2 through the binding.
// Imports from a URL are in apps/worker/api/imports.ts; they share the helpers here.
//
// Adapted from pingdotgg/lawn (MIT): convex/videoActions.ts
// (initiateVideoUpload, signUploadParts, completeMultipartUpload, abortVideoUpload).
import { and, asc, eq, inArray, isNull, ne, or, type SQL } from "drizzle-orm";
import type { Context } from "hono";
import { Hono } from "hono";
import { normalizeCamera } from "#shared/camera.ts";
import {
	completeUploadBody,
	FILE_ROLES,
	type FileMatch,
	type FileRole,
	MAX_PUT_UPLOAD_BYTES,
	MAX_UPLOAD_PARTS,
	PART_SIZE_BYTES,
	signPartsBody,
	startUploadBody,
	type Upload,
} from "#shared/contract.ts";
import { isPhoto } from "#shared/photos.ts";
import { splitList } from "#shared/query.ts";
import type { Db, VideoFileRow, VideoRow } from "../db/client.ts";
import { projects, videoFiles, videos } from "../db/schema.ts";
import { type AppEnv, apiError } from "../http.ts";
import {
	failIfNothingLeft,
	type ProcessOptions,
	processUpload,
	signalVideoChanged,
} from "../media/process.ts";
import { enqueueQcAfterUpload } from "../qc/jobs.ts";
import {
	abortMultipart,
	ChecksumMismatchError,
	completeMultipart,
	listUploadedParts,
	putObject,
	quoteEtag,
	signUploadParts,
	startMultipart,
} from "../storage/r2.ts";
import { afterResponse, getVideoOr404, parseBody, requireWrite } from "./access.ts";
import { cursorOffset, offsetPage, operationQuery, parseQuery } from "./conventions.ts";
import { videoVisibilityConditions } from "./key-scope.ts";
import { hydrateVideo, toVideoFile } from "./mappers.ts";
import { hotRoute } from "./prefetch.ts";
import { emitVideoEvent, folderTeamId } from "./video-store.ts";

export const filesRoutes = new Hono<AppEnv>();

const PART_URL_TTL_SECONDS = 60 * 60;

export function parseRole(value: string | undefined): FileRole {
	if (!(FILE_ROLES as readonly string[]).includes(value ?? "")) {
		apiError(404, "not_found", "Unknown file role; use source or proxy.");
	}
	return value as FileRole;
}

/** Keeps the original name readable in the bucket; strips path separators and control characters. */
export function sanitizeFilename(filename: string): string {
	const cleaned = Array.from(filename, (ch) => {
		const code = ch.charCodeAt(0);
		return code < 0x20 || code === 0x7f || ch === "/" || ch === "\\" ? "_" : ch;
	})
		.join("")
		.trim()
		.slice(-200);
	return cleaned.length > 0 && cleaned !== "." && cleaned !== ".." ? cleaned : "file";
}

/** `raw/<videoId>/source/<filename>`, `cuts/<videoId>/proxy/<filename>`, … */
export function objectKeyFor(video: Pick<VideoRow, "id" | "kind">, role: FileRole, filename: string): string {
	return `${video.kind === "raw" ? "raw" : "cuts"}/${video.id}/${role}/${sanitizeFilename(filename)}`;
}

export async function getFile(db: Db, videoId: string, role: FileRole): Promise<VideoFileRow | undefined> {
	return await db.select().from(videoFiles).where(fileIs(videoId, role)).get();
}

/** `video_id = ? AND role = ?`: one file row. */
export function fileIs(videoId: string, role: FileRole) {
	return and(eq(videoFiles.videoId, videoId), eq(videoFiles.role, role));
}

function r2Failure(error: unknown): never {
	console.error("r2 request failed", error);
	apiError(502, "storage_error", "Storage request failed. Try again.");
}

/**
 * Before a new upload, PUT or import replaces a file: refuse a ready file
 * (409 file_exists) and abort an in-flight multipart upload. An in-flight
 * import needs nothing: its consumer sees the row change and stops.
 */
export async function replaceInFlight(
	env: Env,
	file: VideoFileRow | undefined,
	role: FileRole,
): Promise<void> {
	if (file?.status === "ready") {
		apiError(409, "file_exists", `This video already has a ${role} file.`);
	}
	const multipart = file?.method !== "import" && file?.method !== "put";
	if (file?.status === "uploading" && multipart && file.key && file.uploadId) {
		try {
			await abortMultipart(env, file.key, file.uploadId);
		} catch (error) {
			// The R2 lifecycle rule reaps unfinished uploads after 7 days.
			console.warn("abort of replaced upload failed", file.videoId, role, error);
		}
	}
}

/** A failed video goes back to uploading when a new upload starts; a processing or playing one stays. */
export async function reviveFailedVideo(db: Db, video: VideoRow, now: number): Promise<void> {
	if (video.status !== "failed") return;
	await db
		.update(videos)
		.set({ status: "uploading", errorMessage: null, updatedAt: now })
		.where(and(eq(videos.id, video.id), eq(videos.status, "failed")))
		.run();
}

type FileColumns = Partial<Omit<typeof videoFiles.$inferInsert, "videoId" | "role">> & { updatedAt: number };

/** Writes the file row for a new upload of any method, resetting what the last one left behind. */
export async function upsertFile(db: Db, videoId: string, role: FileRole, row: FileColumns): Promise<void> {
	const values = {
		status: "uploading" as const,
		uploadId: null,
		partSizeBytes: null,
		partCount: null,
		uploadedParts: 0,
		uploadedBytes: null,
		sha256: null,
		importUrl: null,
		error: null,
		width: null,
		height: null,
		// Storage area: a new upload is a new object.
		storageClass: "Standard" as const,
		storageClassCheckedAt: null,
		sha256VerifiedAt: null,
		sha256VerifyResult: null,
		sha256Actual: null,
		camera: null,
		...row,
	};
	await db
		.insert(videoFiles)
		.values({ videoId, role, ...values })
		.onConflictDoUpdate({ target: [videoFiles.videoId, videoFiles.role], set: values })
		.run();
}

async function loadVideoForWrite(c: Context<AppEnv>): Promise<{ video: VideoRow; role: FileRole }> {
	requireWrite(c.get("user"));
	const role = parseRole(c.req.param("role"));
	const video = await getVideoOr404(c.get("db"), c.req.param("videoId") ?? "");
	return { video, role };
}

// ---------------------------------------------------------------------------
// GET /api/videos/:videoId/files -> { data: VideoFile[], nextCursor: null }

filesRoutes.get("/videos/:videoId/files", async (c) => {
	const db = c.get("db");
	const videoId = c.req.param("videoId");
	// The video (404) and its files in one batch: both keyed by the id.
	const [[video], rows] = await db.batch([
		db.select({ id: videos.id }).from(videos).where(eq(videos.id, videoId)).limit(1),
		db.select().from(videoFiles).where(eq(videoFiles.videoId, videoId)),
	]);
	if (!video) apiError(404, "not_found", "Video not found.");
	const files = new Map(rows.map((row) => [row.role, row]));
	return c.json({ data: FILE_ROLES.map((role) => toVideoFile(files.get(role), role)), nextCursor: null });
});

// ---------------------------------------------------------------------------
// GET /api/files?sha256=a,b[&role=source] -> { data: FileMatch[], nextCursor }
//
// Team-wide lookup by checksum (card offload skips clips Kinema already has).
// One D1 request after auth: the team is primed by authentication, and the
// key's folder and kind limits are subqueries of the same statement. A hot
// route (apps/worker/api/prefetch.ts): for an unconstrained caller that request
// rides in the auth batch.
// video_files_sha256_idx (migrations/0012_video_files_sha256.sql) finds the rows.

filesRoutes.get(
	"/files",
	hotRoute("files.lookup", {
		async plan(c, wave, { db, viewer, teamId }) {
			const query = parseQuery(c, operationQuery("files.lookup")) as {
				sha256: string;
				role?: FileRole;
				limit: number;
				cursor?: string;
			};
			const offset = cursorOffset(query.cursor);
			const conditions: SQL[] = [
				inArray(videoFiles.sha256, splitList(query.sha256)),
				// A re-hash (files.verify) found other bytes: the file doesn't hold these.
				or(isNull(videoFiles.sha256VerifyResult), ne(videoFiles.sha256VerifyResult, "mismatch")) as SQL,
				eq(projects.teamId, await teamId()),
				...videoVisibilityConditions(viewer),
			];
			if (query.role) conditions.push(eq(videoFiles.role, query.role));
			const rows = wave.add(
				db
					.select({
						sha256: videoFiles.sha256,
						videoId: videoFiles.videoId,
						folderId: videos.projectId,
						role: videoFiles.role,
						status: videoFiles.status,
					})
					.from(videoFiles)
					.innerJoin(videos, eq(videos.id, videoFiles.videoId))
					.innerJoin(projects, eq(projects.id, videos.projectId))
					.where(and(...conditions))
					.orderBy(asc(videoFiles.sha256), asc(videoFiles.videoId), asc(videoFiles.role))
					.limit(query.limit + 1)
					.offset(offset),
			);
			return () => {
				// sha256 is non-null on every row: it matched the IN list.
				const matches: FileMatch[] = rows().map((r) => ({ ...r, sha256: r.sha256 ?? "" }));
				return c.json(offsetPage(matches, query.limit, offset));
			};
		},
	}),
);

// ---------------------------------------------------------------------------
// Multipart

type MultipartFile = VideoFileRow & {
	key: string;
	uploadId: string;
	partCount: number;
	partSizeBytes: number;
	sizeBytes: number;
};

/** The uploading file row for the path's uploadId (404 when gone) and its video. */
async function loadUpload(
	c: Context<AppEnv>,
	write: boolean,
): Promise<{ file: VideoFileRow; video: VideoRow }> {
	if (write) requireWrite(c.get("user"));
	const db = c.get("db");
	const uploadId = c.req.param("uploadId") ?? "";
	// The file and its video in one query.
	const found = await db
		.select()
		.from(videoFiles)
		.leftJoin(videos, eq(videos.id, videoFiles.videoId))
		.where(eq(videoFiles.uploadId, uploadId))
		.get();
	const file = found?.video_files;
	if (!file || file.status !== "uploading") {
		apiError(404, "not_found", "Upload not found; it may have completed or been cancelled.", {
			hint: "GET /videos/:videoId/files shows each file's status and current uploadId.",
		});
	}
	const video = found.videos;
	if (!video) apiError(404, "not_found", "Video not found.");
	return { file, video };
}

function requireMultipart(file: VideoFileRow): MultipartFile {
	if (
		file.method === "import" ||
		file.method === "put" ||
		!file.key ||
		!file.uploadId ||
		!file.partCount ||
		!file.partSizeBytes ||
		file.sizeBytes === null
	) {
		apiError(409, "not_uploading", "This is an import, not a multipart upload; it has no parts.", {
			hint: "Follow its progress with GET /videos/:videoId/files, or cancel it with DELETE /uploads/:uploadId.",
		});
	}
	return file as MultipartFile;
}

/** Compare-and-set on the uploadId: a write for an upload replaced in the meantime changes nothing. */
function sameUpload(file: VideoFileRow) {
	return and(fileIs(file.videoId, file.role), eq(videoFiles.uploadId, file.uploadId ?? ""));
}

async function checkPhotoUpload(db: Db, video: VideoRow, role: FileRole, type: string) {
	if (type.startsWith("image/") && !isPhoto(type))
		apiError(400, "invalid_body", "Choose a JPEG, PNG or WebP photo.");
	if (
		role === "proxy" &&
		(isPhoto(type) || isPhoto(video.codec) || isPhoto((await getFile(db, video.id, "source"))?.contentType))
	)
		apiError(400, "invalid_body", "Photos only support an original file.");
	if (isPhoto(type) && (video.muxAssetId || (await getFile(db, video.id, "proxy"))?.key))
		apiError(409, "conflict", "Upload the photo as a separate item.");
}

// POST /api/videos/:videoId/files/:role/uploads startUploadBody -> 201 { upload: Upload }
filesRoutes.post("/videos/:videoId/files/:role/uploads", async (c) => {
	const db = c.get("db");
	requireWrite(c.get("user"));
	const role = parseRole(c.req.param("role"));
	// The video (404) and the file row it may replace, side by side.
	const [video, existing] = await Promise.all([
		getVideoOr404(db, c.req.param("videoId") ?? ""),
		getFile(db, c.req.param("videoId") ?? "", role),
	]);
	const body = await parseBody(c, startUploadBody);
	await checkPhotoUpload(db, video, role, body.contentType);

	const partSizeBytes = body.partSizeBytes ?? PART_SIZE_BYTES;
	const partCount = Math.ceil(body.sizeBytes / partSizeBytes);
	if (partCount > MAX_UPLOAD_PARTS) {
		apiError(
			400,
			"too_many_parts",
			`${partCount} parts of ${partSizeBytes} bytes exceeds the limit of ${MAX_UPLOAD_PARTS}.`,
			{
				hint: `Use partSizeBytes of at least ${Math.ceil(body.sizeBytes / MAX_UPLOAD_PARTS)}.`,
			},
		);
	}
	// Restarting replaces any in-flight upload or import for this file.
	await replaceInFlight(c.env, existing, role);

	const key = objectKeyFor(video, role, body.filename);
	let uploadId: string;
	try {
		({ uploadId } = await startMultipart(c.env, key, body.contentType));
	} catch (error) {
		r2Failure(error);
	}

	const now = Date.now();
	await upsertFile(db, video.id, role, {
		method: "multipart",
		key,
		filename: body.filename,
		contentType: body.contentType,
		sizeBytes: body.sizeBytes,
		uploadId,
		partSizeBytes,
		partCount,
		// A restart replaces the size too; an uploader that doesn't say leaves it unknown.
		width: body.width ?? null,
		height: body.height ?? null,
		camera: body.camera ? normalizeCamera(body.camera) : null,
		updatedAt: now,
	});
	await reviveFailedVideo(db, video, now);
	afterResponse(c, signalVideoChanged(c.env, db, video));

	const upload: Upload = {
		uploadId,
		videoId: video.id,
		role,
		key,
		sizeBytes: body.sizeBytes,
		partSizeBytes,
		partCount,
	};
	return c.json({ upload }, 201);
});

// GET /api/uploads/:uploadId/parts -> { data: UploadPart[], nextCursor: null } (for resuming)
filesRoutes.get("/uploads/:uploadId/parts", async (c) => {
	const db = c.get("db");
	const file = requireMultipart((await loadUpload(c, false)).file);
	let parts: { partNumber: number; etag: string; sizeBytes: number }[];
	try {
		parts = await listUploadedParts(c.env, file.key, file.uploadId);
	} catch (error) {
		r2Failure(error);
	}
	await db
		.update(videoFiles)
		.set({ uploadedParts: Math.min(parts.length, file.partCount), updatedAt: Date.now() })
		.where(sameUpload(file))
		.run();
	return c.json({ data: parts, nextCursor: null });
});

// POST /api/uploads/:uploadId/parts signPartsBody -> { parts: SignedPart[] }
filesRoutes.post("/uploads/:uploadId/parts", async (c) => {
	const db = c.get("db");
	const { file: row } = await loadUpload(c, true);
	const body = await parseBody(c, signPartsBody);
	const file = requireMultipart(row);

	const unique = new Set(body.partNumbers);
	if (unique.size !== body.partNumbers.length) apiError(400, "invalid_parts", "Duplicate part numbers.");
	if (body.partNumbers.some((n) => n > file.partCount)) {
		apiError(400, "invalid_parts", `Part numbers must be between 1 and ${file.partCount}.`);
	}

	let parts: { partNumber: number; url: string }[];
	try {
		parts = await signUploadParts(c.env, file.key, file.uploadId, body.partNumbers, PART_URL_TTL_SECONDS);
	} catch (error) {
		r2Failure(error);
	}
	// Signing a batch is the client's heartbeat: the stale-upload sweep keys off updatedAt.
	await db.update(videoFiles).set({ updatedAt: Date.now() }).where(sameUpload(file)).run();
	return c.json({ parts });
});

/** Size every part must have: full parts, then the remainder. */
export function expectedPartSize(sizeBytes: number, partSizeBytes: number, partNumber: number): number {
	return Math.min(partSizeBytes, sizeBytes - (partNumber - 1) * partSizeBytes);
}

/**
 * After a file's bytes are all in R2: start processing, signal the change and
 * emit video.upload.completed. Responds with the video.
 */
async function finishUpload(
	c: Context<AppEnv>,
	video: VideoRow,
	role: FileRole,
	method: "multipart" | "put",
	/** The video and its files, read in the batch that marked the file ready. */
	loaded?: ProcessOptions["loaded"],
): Promise<Response> {
	const db = c.get("db");
	// One video.changed signal, after the response (processUpload would send one too).
	const result = await processUpload(c.env, db, video.id, { signal: false, loaded });
	const processed = result?.video ?? video;
	afterResponse(c, signalVideoChanged(c.env, db, processed));
	// The response's video and the event's (same shape), and the folder's team:
	// the ones processUpload's own event carried, else read at once.
	const [hydrated, teamId] = result?.shaped
		? [result.shaped.video, result.shaped.teamId]
		: await Promise.all([hydrateVideo(db, processed), folderTeamId(db, processed.projectId)]);
	// processUpload emits video.processing / video.failed itself.
	await emitVideoEvent(c, processed, "video.upload.completed", { role, method }, { teamId, video: hydrated });
	// Automatic quality checks on the new file (apps/worker/qc); never blocks or fails the upload.
	const { principal } = c.var;
	if (!isPhoto(processed.codec))
		afterResponse(
			c,
			enqueueQcAfterUpload(c.env, db, video.id, role, "upload", {
				userId: principal.user.id,
				keyId: principal.key?.id ?? null,
			}),
		);
	return c.json({ video: hydrated });
}

// POST /api/uploads/:uploadId/complete completeUploadBody -> { video: Video }
filesRoutes.post("/uploads/:uploadId/complete", async (c) => {
	const db = c.get("db");
	const { file: row, video } = await loadUpload(c, true);
	const body = await parseBody(c, completeUploadBody);
	const file = requireMultipart(row);

	// Every part exactly once.
	const byNumber = new Map(body.parts.map((p) => [p.partNumber, p.etag]));
	if (byNumber.size !== body.parts.length || byNumber.size !== file.partCount) {
		apiError(
			400,
			"incomplete_upload",
			`Expected ${file.partCount} distinct parts, got ${body.parts.length}.`,
		);
	}
	for (let n = 1; n <= file.partCount; n++) {
		if (!byNumber.has(n)) apiError(400, "incomplete_upload", `Part ${n} is missing.`);
	}

	// Check what R2 actually holds before stitching: every part present, the
	// ETag the client reports, and the size the plan says.
	let uploaded: { partNumber: number; etag: string; sizeBytes: number }[];
	try {
		uploaded = await listUploadedParts(c.env, file.key, file.uploadId);
	} catch (error) {
		r2Failure(error);
	}
	const inR2 = new Map(uploaded.map((p) => [p.partNumber, p]));
	for (let n = 1; n <= file.partCount; n++) {
		const part = inR2.get(n);
		if (!part) apiError(400, "incomplete_upload", `Part ${n} hasn't reached storage. Upload it again.`);
		if (quoteEtag(part.etag) !== quoteEtag(byNumber.get(n) ?? "")) {
			apiError(400, "etag_mismatch", `Part ${n} doesn't match what storage holds. Upload it again.`);
		}
		const expected = expectedPartSize(file.sizeBytes, file.partSizeBytes, n);
		if (part.sizeBytes !== expected) {
			apiError(400, "part_size_mismatch", `Part ${n} is ${part.sizeBytes} bytes; expected ${expected}.`);
		}
	}

	try {
		await completeMultipart(
			c.env,
			file.key,
			file.uploadId,
			body.parts.map((p) => ({ partNumber: p.partNumber, etag: quoteEtag(p.etag) })),
		);
	} catch (error) {
		// Leave the upload in place: completing again is safe, re-uploading 90 GB isn't.
		r2Failure(error);
	}

	// The file marked ready, then (same batch, so they see it) the video and
	// its files for processUpload.
	const [, videoRows, fileRows] = await db.batch([
		db
			.update(videoFiles)
			.set({
				status: "ready",
				uploadId: null,
				uploadedParts: file.partCount,
				sha256: body.sha256?.toLowerCase() ?? null,
				...(body.camera ? { camera: normalizeCamera(body.camera) } : {}),
				error: null,
				updatedAt: Date.now(),
			})
			.where(sameUpload(file)),
		db.select().from(videos).where(eq(videos.id, video.id)).limit(1),
		db.select().from(videoFiles).where(eq(videoFiles.videoId, video.id)),
	]);
	return await finishUpload(c, video, file.role, "multipart", { video: videoRows[0], files: fileRows });
});

// DELETE /api/uploads/:uploadId -> { video: Video } (cancels a multipart upload or an import)
filesRoutes.delete("/uploads/:uploadId", async (c) => {
	const db = c.get("db");
	const { file, video } = await loadUpload(c, true);
	const cancelled = await db
		.update(videoFiles)
		.set({
			status: "missing",
			key: null,
			uploadId: null,
			uploadedParts: 0,
			uploadedBytes: null,
			error: null,
			updatedAt: Date.now(),
		})
		.where(sameUpload(file))
		.returning({ videoId: videoFiles.videoId })
		.get();
	if (!cancelled) apiError(404, "not_found", "Upload not found; it may have completed or been cancelled.");
	// An import's consumer notices the row change and aborts its own R2 upload.
	if (file.method !== "import" && file.key && file.uploadId) {
		try {
			await abortMultipart(c.env, file.key, file.uploadId);
		} catch (error) {
			// The R2 lifecycle rule reaps unfinished uploads after 7 days.
			console.warn("abort failed", video.id, file.role, error);
		}
	}
	// With env, failIfNothingLeft emits video.failed itself.
	await failIfNothingLeft(db, video.id, "Upload cancelled.", c.env);
	const after = await getVideoOr404(db, video.id);
	afterResponse(c, signalVideoChanged(c.env, db, after));
	return c.json({ video: await hydrateVideo(db, after) });
});

// ---------------------------------------------------------------------------
// PUT /api/videos/:videoId/files/:role (body: the file) -> { video: Video }

filesRoutes.put("/videos/:videoId/files/:role", async (c) => {
	const db = c.get("db");
	const { video, role } = await loadVideoForWrite(c);
	const query = parseQuery(c, operationQuery("files.put")) as { filename?: string; sha256?: string };

	const lengthHeader = c.req.header("content-length")?.trim();
	if (lengthHeader === undefined || !/^\d+$/.test(lengthHeader)) {
		apiError(411, "length_required", "Send the file with a Content-Length header.");
	}
	const sizeBytes = Number(lengthHeader);
	if (sizeBytes > MAX_PUT_UPLOAD_BYTES) {
		apiError(
			413,
			"payload_too_large",
			`The file is ${sizeBytes} bytes; PUT takes at most ${MAX_PUT_UPLOAD_BYTES}.`,
		);
	}
	const body = c.req.raw.body;
	if (sizeBytes === 0 || !body) apiError(400, "invalid_body", "The body is empty; send the file.");

	const filename = query.filename ?? role;
	const contentType = c.req.header("content-type")?.trim() || "application/octet-stream";
	await checkPhotoUpload(db, video, role, contentType);
	await replaceInFlight(c.env, await getFile(db, video.id, role), role);
	const key = objectKeyFor(video, role, filename);
	const sha256 = query.sha256?.toLowerCase() ?? null;
	const started = Date.now();
	await upsertFile(db, video.id, role, {
		method: "put",
		key,
		filename,
		contentType,
		sizeBytes,
		uploadedBytes: 0,
		sha256,
		updatedAt: started,
	});
	await reviveFailedVideo(db, video, started);
	// Only while this PUT still owns the row (another upload may have replaced it).
	const stillOurs = and(
		fileIs(video.id, role),
		eq(videoFiles.status, "uploading"),
		eq(videoFiles.method, "put"),
		eq(videoFiles.updatedAt, started),
	);

	try {
		// FixedLengthStream gives R2 the known length it needs, and errors if the body is shorter or longer.
		await putObject(c.env, key, body.pipeThrough(new FixedLengthStream(sizeBytes)), {
			contentType,
			sha256: sha256 ?? undefined,
		});
	} catch (error) {
		const mismatch = error instanceof ChecksumMismatchError;
		const message = mismatch
			? "The body's SHA-256 doesn't match the sha256 parameter; nothing was stored."
			: "The upload didn't finish; storage didn't receive the whole file.";
		if (!mismatch) console.warn("put upload failed", video.id, role, error);
		await db
			.update(videoFiles)
			.set({ status: "failed", uploadedBytes: null, error: message, updatedAt: Date.now() })
			.where(stillOurs)
			.run();
		await failIfNothingLeft(db, video.id, message, c.env);
		afterResponse(c, signalVideoChanged(c.env, db, video));
		if (mismatch) {
			apiError(400, "invalid_body", message, { hint: "Send the file's exact hex SHA-256, or omit sha256." });
		}
		apiError(502, "storage_error", message);
	}

	const done = await db
		.update(videoFiles)
		.set({ status: "ready", uploadedBytes: null, error: null, updatedAt: Date.now() })
		.where(stillOurs)
		.returning({ videoId: videoFiles.videoId })
		.get();
	if (!done) {
		apiError(409, "conflict", "Another upload replaced this file while it was being sent.", {
			hint: "GET /videos/:videoId/files to see the file's current state.",
		});
	}
	return await finishUpload(c, video, role, "put");
});
