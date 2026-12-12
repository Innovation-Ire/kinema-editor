// Server-side import of a file from a URL: POST /videos/:videoId/files/:role/import
// validates the URL, marks the file uploading (method import) and queues a
// job on WEBHOOK_QUEUE (apps/worker/index.ts routes `kind: "import"` messages
// here). The consumer downloads the file and streams it into R2 through the
// binding, then marks it ready and starts processing, like any upload.
//
// Safety: the URL and every redirect hop pass the webhook SSRF rules
// (apps/worker/events/url-safety.ts): https only, no credentials, no private,
// loopback or link-local hosts, not Kinema itself. Redirects are followed by
// hand (redirect: "manual") so each hop is checked before it is fetched.
//
// Limits: a queue consumer gets 15 minutes of wall time, so the imports in
// one batch run one after another against a shared 13-minute deadline. An
// import that runs out of time with the whole budget fails (use multipart for
// files that large); one that started late is re-queued to start afresh.
// Files of a known length up to MAX_PUT_UPLOAD_BYTES go in one R2 put (with
// sha256 verified by R2); anything else streams through the binding's
// multipart API in fixed-size parts, updating uploaded_bytes after each part
// and hashing as it goes when a sha256 was given.
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import {
	FILE_ROLES,
	type FileRole,
	importFileBody,
	MAX_FILE_SIZE_BYTES,
	MAX_PUT_UPLOAD_BYTES,
} from "#shared/contract.ts";
import { MAX_IMPORT_REDIRECTS } from "#shared/operations/files.ts";
import { type Db, getDb } from "../db/client.ts";
import { videoFiles, videos } from "../db/schema.ts";
import { emitEventFromEnv } from "../events/emit.ts";
import { checkWebhookUrl, type UrlCheck } from "../events/url-safety.ts";
import { type AppEnv, apiError } from "../http.ts";
import { failIfNothingLeft, processUpload, signalVideoChanged } from "../media/process.ts";
import { enqueueQcAfterUpload } from "../qc/jobs.ts";
import { ChecksumMismatchError, putObject } from "../storage/r2.ts";
import { afterResponse, getVideoOr404, parseBody, requireWrite } from "./access.ts";
import {
	fileIs,
	getFile,
	objectKeyFor,
	parseRole,
	replaceInFlight,
	reviveFailedVideo,
	upsertFile,
} from "./files.ts";
import { toHex } from "./key-secret.ts";
import { hydrateVideo } from "./mappers.ts";
import { folderTeamId } from "./video-store.ts";

export const importRoutes = new Hono<AppEnv>();

/** Queue messages for imports carry this kind; apps/worker/index.ts routes them here. */
export const IMPORT_MESSAGE_KIND = "import";

const importMessageSchema = z.object({
	kind: z.literal(IMPORT_MESSAGE_KIND),
	/** The file row's uploadId while this import owns it; anything else means cancelled or replaced. */
	importId: z.string().min(1),
	videoId: z.string().min(1),
	role: z.enum(FILE_ROLES),
	/** The full URL, query included (only origin + path is stored in the database). */
	url: z.string(),
	key: z.string().min(1),
	contentType: z.string().nullable(),
	sizeBytes: z.number().int().positive().nullable(),
	sha256: z.string().nullable(),
	/** The API's own hostname, refused as a target. */
	selfHost: z.string().nullable(),
	/** Who asked, for the video.upload.completed event. */
	actor: z.object({ userId: z.string(), keyId: z.string().nullable() }).nullable(),
});
export type ImportMessage = z.infer<typeof importMessageSchema>;

/** Seams for tests: the upstream fetch, the clock and the size/time limits. */
export type ImportDeps = {
	fetch: (url: string, init: RequestInit) => Promise<Response>;
	now: () => number;
	/** Multipart part size; R2 needs equal parts (≥ 5 MiB) except the last. */
	partSizeBytes: number;
	/** Known lengths up to this go in a single put. */
	singlePutMaxBytes: number;
	/** Wall time for one batch of imports (a queue consumer gets 15 minutes). */
	deadlineMs: number;
	/** Deliveries before a retryable failure (5xx, network) becomes final. */
	maxAttempts: number;
};

export const DEFAULT_IMPORT_DEPS: ImportDeps = {
	fetch: (url, init) => fetch(url, init),
	now: () => Date.now(),
	partSizeBytes: 32 * 1024 ** 2,
	singlePutMaxBytes: MAX_PUT_UPLOAD_BYTES,
	deadlineMs: 13 * 60 * 1000,
	maxAttempts: 4,
};

/** checkWebhookUrl, worded for imports. */
export function checkImportUrl(raw: string, selfHost?: string | null): UrlCheck {
	const check = checkWebhookUrl(raw, selfHost ?? undefined);
	return check.ok ? check : { ok: false, reason: check.reason.replace(/^Webhook URLs/, "Import URLs") };
}

/** The URL's last path segment, decoded; null when there is none. */
export function filenameFromUrl(url: URL): string | null {
	const last = url.pathname.split("/").filter(Boolean).pop();
	if (!last) return null;
	try {
		return decodeURIComponent(last);
	} catch {
		return last;
	}
}

// ---------------------------------------------------------------------------
// POST /api/videos/:videoId/files/:role/import importFileBody -> 202 { video: Video }

importRoutes.post("/videos/:videoId/files/:role/import", async (c) => {
	const db = c.get("db");
	requireWrite(c.get("user"));
	const role = parseRole(c.req.param("role"));
	const video = await getVideoOr404(db, c.req.param("videoId"));
	const body = await parseBody(c, importFileBody);

	const selfHost = new URL(c.req.url).hostname;
	const check = checkImportUrl(body.url, selfHost);
	if (!check.ok) apiError(400, "invalid_url", check.reason);
	await replaceInFlight(c.env, await getFile(db, video.id, role), role);

	const url = new URL(check.url);
	const filename = body.filename ?? filenameFromUrl(url) ?? role;
	const key = objectKeyFor(video, role, filename);
	const importId = `imp_${crypto.randomUUID()}`;
	const sha256 = body.sha256?.toLowerCase() ?? null;
	const now = Date.now();
	await upsertFile(db, video.id, role, {
		method: "import",
		key,
		filename,
		contentType: body.contentType ?? null,
		sizeBytes: body.sizeBytes ?? null,
		uploadId: importId,
		uploadedBytes: 0,
		sha256,
		// Never the query string: signed URLs carry their credentials there.
		importUrl: `${url.origin}${url.pathname}`,
		updatedAt: now,
	});
	await reviveFailedVideo(db, video, now);

	const principal = c.get("principal");
	const message: ImportMessage = {
		kind: IMPORT_MESSAGE_KIND,
		importId,
		videoId: video.id,
		role,
		url: check.url,
		key,
		contentType: body.contentType ?? null,
		sizeBytes: body.sizeBytes ?? null,
		sha256,
		selfHost,
		actor: { userId: principal.user.id, keyId: principal.key?.id ?? null },
	};
	try {
		await c.env.WEBHOOK_QUEUE.send(message);
	} catch (error) {
		console.error("import enqueue failed", video.id, role, error);
		const ours = and(fileIs(video.id, role), eq(videoFiles.uploadId, importId));
		await db
			.update(videoFiles)
			.set({ status: "failed", uploadId: null, error: "Couldn't queue the import.", updatedAt: Date.now() })
			.where(ours)
			.run();
		await failIfNothingLeft(db, video.id, "Couldn't queue the import.", c.env);
		apiError(500, "internal", "Couldn't queue the import. Try again.");
	}
	const updated = await getVideoOr404(db, video.id);
	afterResponse(c, signalVideoChanged(c.env, db, updated));
	return c.json({ video: await hydrateVideo(db, updated) }, 202);
});

// ---------------------------------------------------------------------------
// Queue consumer

/** Why an import stopped. `retryable`: a later delivery may succeed (5xx, network, storage). */
class ImportFailure extends Error {
	constructor(
		message: string,
		readonly retryable: boolean,
	) {
		super(message);
		this.name = "ImportFailure";
	}
}

/** The batch ran out of wall time before this import could finish. */
class OutOfTime extends Error {}

type Job = ImportMessage & { role: FileRole };
type Outcome = { kind: "done"; sizeBytes: number; contentType: string } | { kind: "replaced" };

/** Downloads, following up to MAX_IMPORT_REDIRECTS redirects and checking every hop. */
async function fetchUpstream(job: Job, deps: ImportDeps): Promise<Response> {
	let current = job.url;
	for (let hop = 0; ; hop++) {
		let res: Response;
		try {
			res = await deps.fetch(current, {
				redirect: "manual",
				headers: { accept: "*/*", "user-agent": "Kinema-Import/1.0" },
			});
		} catch {
			throw new ImportFailure(`Couldn't reach ${new URL(current).host}.`, true);
		}
		if (res.status >= 300 && res.status < 400 && res.status !== 304) {
			await res.body?.cancel();
			const location = res.headers.get("location");
			if (!location)
				throw new ImportFailure(`The URL answered HTTP ${res.status} without a Location.`, false);
			if (hop >= MAX_IMPORT_REDIRECTS) {
				throw new ImportFailure(`The URL redirected more than ${MAX_IMPORT_REDIRECTS} times.`, false);
			}
			let next: string;
			try {
				next = new URL(location, current).toString();
			} catch {
				throw new ImportFailure("The URL redirected to an invalid location.", false);
			}
			const check = checkImportUrl(next, job.selfHost);
			if (!check.ok)
				throw new ImportFailure(`The URL redirected somewhere not allowed: ${check.reason}`, false);
			current = check.url;
			continue;
		}
		if (res.ok) return res;
		await res.body?.cancel();
		throw new ImportFailure(`The URL answered HTTP ${res.status}.`, res.status >= 500);
	}
}

/** Content-Length when it describes the bytes we will read (not a compressed transfer). */
function knownLength(res: Response): number | null {
	const encoding = res.headers.get("content-encoding")?.trim().toLowerCase();
	if (encoding && encoding !== "identity") return null;
	const raw = res.headers.get("content-length")?.trim();
	return raw && /^\d+$/.test(raw) ? Number(raw) : null;
}

function tooBig(total: number, job: Job): ImportFailure | null {
	if (total > MAX_FILE_SIZE_BYTES) {
		return new ImportFailure(`The file is larger than ${MAX_FILE_SIZE_BYTES} bytes (250 GiB).`, false);
	}
	if (job.sizeBytes !== null && total > job.sizeBytes) {
		return new ImportFailure(`The URL serves more than the ${job.sizeBytes} bytes sizeBytes said.`, false);
	}
	return null;
}

/** Reads the body into fixed-size parts and uploads each through the binding's multipart API. */
async function multipartImport(
	env: Env,
	db: Db,
	job: Job,
	body: ReadableStream<Uint8Array>,
	contentType: string,
	ours: ReturnType<typeof ownsFile>,
	deps: ImportDeps,
	deadline: number,
): Promise<Outcome> {
	const upload = await env.BUCKET.createMultipartUpload(job.key, { httpMetadata: { contentType } });
	const reader = body.getReader();
	const digest = job.sha256 ? new crypto.DigestStream("SHA-256") : null;
	const digestWriter = digest?.getWriter();
	const parts: R2UploadedPart[] = [];
	let total = 0;
	let finished = false;
	try {
		let leftover: Uint8Array | null = null;
		let streamDone = false;
		while (!streamDone) {
			// Fill one part: exactly partSizeBytes, or less at the end of the stream.
			const buffer = new Uint8Array(deps.partSizeBytes);
			let filled = 0;
			while (filled < buffer.length) {
				let chunk: Uint8Array | null = leftover;
				leftover = null;
				if (!chunk) {
					const read = await reader.read();
					if (read.done) {
						streamDone = true;
						break;
					}
					chunk = read.value;
				}
				const take = Math.min(chunk.length, buffer.length - filled);
				buffer.set(chunk.subarray(0, take), filled);
				filled += take;
				if (take < chunk.length) leftover = chunk.subarray(take);
			}
			if (filled === 0) break;
			const bytes = buffer.subarray(0, filled);
			total += filled;
			const over = tooBig(total, job);
			if (over) throw over;
			if (deps.now() > deadline) throw new OutOfTime();
			await digestWriter?.write(bytes);
			parts.push(await upload.uploadPart(parts.length + 1, bytes));
			const progressed = await db
				.update(videoFiles)
				.set({ uploadedBytes: total, updatedAt: deps.now() })
				.where(ours)
				.returning({ videoId: videoFiles.videoId })
				.get();
			if (!progressed) return { kind: "replaced" };
		}
		if (total === 0) throw new ImportFailure("The URL served an empty file.", false);
		if (job.sizeBytes !== null && total !== job.sizeBytes) {
			throw new ImportFailure(`The URL served ${total} bytes; sizeBytes said ${job.sizeBytes}.`, false);
		}
		if (digest && digestWriter) {
			await digestWriter.close();
			const actual = toHex(new Uint8Array(await digest.digest));
			if (actual !== job.sha256) {
				throw new ImportFailure(`The file's SHA-256 is ${actual}, not the sha256 given.`, false);
			}
		}
		await upload.complete(parts);
		finished = true;
		return { kind: "done", sizeBytes: total, contentType };
	} finally {
		if (!finished) {
			await reader.cancel().catch(() => undefined);
			await upload
				.abort()
				.catch((error: unknown) => console.warn("import multipart abort failed", job.key, error));
		}
	}
}

/** `uploadId = importId` on the file row: this import still owns it. */
function ownsFile(job: Job) {
	return and(
		fileIs(job.videoId, job.role),
		eq(videoFiles.status, "uploading"),
		eq(videoFiles.uploadId, job.importId),
	);
}

async function runImport(env: Env, db: Db, job: Job, deps: ImportDeps, deadline: number): Promise<Outcome> {
	const ours = ownsFile(job);
	const res = await fetchUpstream(job, deps);
	const length = knownLength(res);
	if (length !== null) {
		const over = tooBig(length, job);
		if (over) {
			await res.body?.cancel();
			throw over;
		}
		if (job.sizeBytes !== null && length !== job.sizeBytes) {
			await res.body?.cancel();
			throw new ImportFailure(`The URL serves ${length} bytes; sizeBytes said ${job.sizeBytes}.`, false);
		}
	}
	const contentType =
		job.contentType ?? (res.headers.get("content-type")?.split(";")[0]?.trim() || "application/octet-stream");
	const started = await db
		.update(videoFiles)
		.set({ contentType, sizeBytes: length ?? job.sizeBytes, uploadedBytes: 0, updatedAt: deps.now() })
		.where(ours)
		.returning({ videoId: videoFiles.videoId })
		.get();
	if (!started) {
		await res.body?.cancel();
		return { kind: "replaced" };
	}
	if (!res.body || length === 0) {
		await res.body?.cancel();
		throw new ImportFailure("The URL served an empty file.", false);
	}

	if (length !== null && length <= deps.singlePutMaxBytes) {
		try {
			await putObject(env, job.key, res.body.pipeThrough(new FixedLengthStream(length)), {
				contentType,
				sha256: job.sha256 ?? undefined,
			});
		} catch (error) {
			if (error instanceof ChecksumMismatchError) {
				throw new ImportFailure("The file's SHA-256 doesn't match the sha256 given.", false);
			}
			console.warn("import put failed", job.videoId, job.role, error);
			throw new ImportFailure("The download or the write to storage broke off.", true);
		}
		return { kind: "done", sizeBytes: length, contentType };
	}
	try {
		return await multipartImport(env, db, job, res.body, contentType, ours, deps, deadline);
	} catch (error) {
		if (error instanceof ImportFailure || error instanceof OutOfTime) throw error;
		console.warn("import multipart failed", job.videoId, job.role, error);
		throw new ImportFailure("The download or the write to storage broke off.", true);
	}
}

/** Marks the file ready, starts processing and records video.upload.completed. */
async function finishImport(env: Env, db: Db, job: Job, outcome: Outcome & { kind: "done" }, now: number) {
	const done = await db
		.update(videoFiles)
		.set({
			status: "ready",
			sizeBytes: outcome.sizeBytes,
			contentType: outcome.contentType,
			uploadId: null,
			uploadedBytes: null,
			error: null,
			updatedAt: now,
		})
		.where(ownsFile(job))
		.returning({ key: videoFiles.key })
		.get();
	if (!done) {
		// Replaced while finishing: drop our object unless the new upload writes the same key.
		const current = await getFile(db, job.videoId, job.role);
		if (current?.key !== job.key) await env.BUCKET.delete(job.key).catch(() => undefined);
		return;
	}
	// One video.changed signal, below (processUpload would send one too).
	const result = await processUpload(env, db, job.videoId, { signal: false });
	if (!result) return;
	const processed = result.video;
	await signalVideoChanged(env, db, processed);
	// The team and video processUpload's own event carried, else read them.
	const teamId = result.shaped ? result.shaped.teamId : await folderTeamId(db, processed.projectId);
	if (!teamId) return;
	await emitEventFromEnv(env, db, {
		type: "video.upload.completed",
		teamId,
		folderId: processed.projectId,
		videoId: processed.id,
		actor: job.actor,
		data: {
			video: result.shaped?.video ?? (await hydrateVideo(db, processed)),
			role: job.role,
			method: "import",
		},
	});
	// Automatic quality checks on the new file (apps/worker/qc). Never throws.
	await enqueueQcAfterUpload(env, db, processed.id, job.role, "import", job.actor);
}

/** Marks the file failed with `message`, and the video too if nothing else is left. */
async function failImport(env: Env, db: Db, job: Job, message: string, now: number): Promise<void> {
	const failed = await db
		.update(videoFiles)
		.set({ status: "failed", uploadId: null, uploadedBytes: null, error: message, updatedAt: now })
		.where(ownsFile(job))
		.returning({ videoId: videoFiles.videoId })
		.get();
	if (!failed) return;
	await failIfNothingLeft(db, job.videoId, `Import failed. ${message}`, env);
	const video = await db.select().from(videos).where(eq(videos.id, job.videoId)).get();
	if (video) await signalVideoChanged(env, db, video);
}

/** Retry delay: 1, 2, 4 … minutes, at most 15. */
function backoffSeconds(attempts: number): number {
	return Math.min(60 * 2 ** Math.max(0, attempts - 1), 900);
}

async function handleOne(
	message: Message<unknown>,
	env: Env,
	db: Db,
	deps: ImportDeps,
	deadline: number,
	fullBudget: boolean,
): Promise<"ran" | "skipped"> {
	const parsed = importMessageSchema.safeParse(message.body);
	if (!parsed.success) {
		console.warn("import message dropped: malformed", message.id);
		message.ack();
		return "skipped";
	}
	const job = parsed.data;
	const owned = await db.select().from(videoFiles).where(ownsFile(job)).get();
	if (!owned) {
		// Cancelled, replaced by another upload, or already finished.
		message.ack();
		return "skipped";
	}
	const requeue = async () => {
		await db.update(videoFiles).set({ uploadedBytes: 0, updatedAt: deps.now() }).where(ownsFile(job)).run();
		await env.WEBHOOK_QUEUE.send(job);
		message.ack();
	};
	if (deps.now() > deadline) {
		await requeue();
		return "skipped";
	}
	try {
		const outcome = await runImport(env, db, job, deps, deadline);
		if (outcome.kind === "done") await finishImport(env, db, job, outcome, deps.now());
		message.ack();
	} catch (error) {
		await settleFailure(error, message, env, db, job, deps, fullBudget, requeue);
	}
	return "ran";
}

async function settleFailure(
	error: unknown,
	message: Message<unknown>,
	env: Env,
	db: Db,
	job: Job,
	deps: ImportDeps,
	fullBudget: boolean,
	requeue: () => Promise<void>,
): Promise<void> {
	if (error instanceof OutOfTime) {
		if (fullBudget) {
			await failImport(
				env,
				db,
				job,
				"The import took longer than 13 minutes. Upload a file this large with a multipart upload.",
				deps.now(),
			);
			message.ack();
		} else {
			await requeue();
		}
		return;
	}
	const failure =
		error instanceof ImportFailure ? error : new ImportFailure("The import broke off unexpectedly.", true);
	if (!(error instanceof ImportFailure)) console.error("import failed", job.videoId, job.role, error);
	if (failure.retryable && message.attempts < deps.maxAttempts) {
		await db
			.update(videoFiles)
			.set({ uploadedBytes: 0, error: `${failure.message} Retrying.`, updatedAt: deps.now() })
			.where(ownsFile(job))
			.run();
		message.retry({ delaySeconds: backoffSeconds(message.attempts) });
		return;
	}
	await failImport(env, db, job, failure.message, deps.now());
	message.ack();
}

/**
 * Queue consumer for import jobs. Runs them one after another (each can hold
 * a 32 MiB part in memory) against one deadline. Never throws: every message
 * is acked, retried or re-queued.
 */
export async function handleImportBatch(
	messages: readonly Message<unknown>[],
	env: Env,
	overrides: Partial<ImportDeps> = {},
): Promise<void> {
	const deps = { ...DEFAULT_IMPORT_DEPS, ...overrides };
	const db = getDb(env);
	const batchStart = deps.now();
	const deadline = batchStart + deps.deadlineMs;
	// Only the first import that actually runs has the whole budget.
	let fullBudget = true;
	for (const message of messages) {
		try {
			if ((await handleOne(message, env, db, deps, deadline, fullBudget)) === "ran") fullBudget = false;
		} catch (error) {
			console.error("import message failed", message.id, error);
			message.retry({ delaySeconds: backoffSeconds(message.attempts) });
		}
	}
}
