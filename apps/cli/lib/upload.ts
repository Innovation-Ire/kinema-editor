// Uploading one file (proxy or source) of a video, the fastest safe way:
// - a file that fits in one part (5 MiB) with no upload in progress goes in
//   one PUT (PUT /videos/:id/files/:role), verified by SHA-256;
// - anything else is a resumable multipart upload straight to R2 through
//   presigned part URLs (following spikes/phase0-upload.ts in lawn), in parts
//   the CLI sizes itself (choosePartSize: 5 to 8 MiB for a review copy, up
//   to 32 MiB for a large original), CONCURRENCY part PUTs at a time, retries
//   with backoff, and the state file rewritten after every part. One
//   connection gets a small share of a busy link; several fill it (bench
//   transfer.multipart: 2.8 Mbps on one stream, 12.8 on eight).
//
// SHA-256 while streaming: one reader takes the parts in order, hashes each
// as it reads it and hands the bytes to a free upload slot, so the file is
// read once (a retry re-sends the bytes in memory). The hash state is
// checkpointed in the state file with the parts, so `kinema resume`
// continues it; the digest goes to the server when the upload completes.
// Memory: (CONCURRENCY + 1) parts.
//
// Resuming v1-era uploads: a multipart upload is addressed by its uploadId,
// which is R2's multipart upload id under both API versions (v1 kept it in
// the same video_files.upload_id column), so a state file the v1 CLI wrote
// continues through /uploads/:uploadId/... without re-sending finished parts.

import { type CameraMetadata, cameraMetadataSchema } from "#shared/camera.ts";
import {
	type FileRole,
	MAX_PUT_UPLOAD_BYTES,
	MAX_UPLOAD_PARTS,
	MIN_PART_SIZE_BYTES,
	PART_SIZE_BYTES,
	startUploadBody,
	type Video,
	type VideoFile,
} from "#shared/contract.ts";
import { ApiError, backoffMs, type KinemaApi, type UploadPart } from "./api.ts";
import { type ResumableSha256, resumableSha256 } from "./fast-sha256.ts";
import {
	endStatus,
	formatBytes,
	formatCompactDuration,
	formatPercent,
	formatRate,
	out,
	RateMeter,
	status,
	warn,
} from "./format.ts";
import { type RoleUpload, saveState, type UploadState } from "./state.ts";

/** Part PUTs in flight per file (see apps/cli/README.md: eight beat one on a shared link). */
export const CONCURRENCY = 8;
const MiB = 1024 ** 2;
/** Part size for files of CONCURRENCY parts or more (smaller files go down to R2's 5 MiB). */
export const MIN_CLIENT_PART_BYTES = 8 * MiB;
/** Largest part it asks for unless the 10,000-part limit needs more; bounds the memory a reader holds. */
export const MAX_CLIENT_PART_BYTES = 32 * MiB;
/** Aim for about this many parts: fewer state writes and sign calls on large originals. */
const TARGET_PARTS = 1000;
/** Parts signed per request; the contract allows up to 100. */
export const SIGN_BATCH = 50;
/** Re-sign a URL older than this before using it (the server's expiry is not in the contract). */
const URL_MAX_AGE_MS = 20 * 60_000;
const PART_ATTEMPTS = 8;
/** 64 MiB at 1 Mbps is ~9 minutes; anything slower is treated as stalled. */
const PART_TIMEOUT_MS = 15 * 60_000;
const MAX_PARTS = MAX_UPLOAD_PARTS;

// ---------------------------------------------------------------------------
// Pure planning and reconciliation

export type PartRange = { partNumber: number; start: number; end: number };

export function partRange(partNumber: number, partSizeBytes: number, sizeBytes: number): PartRange {
	const start = (partNumber - 1) * partSizeBytes;
	return { partNumber, start, end: Math.min(start + partSizeBytes, sizeBytes) };
}

export function planParts(sizeBytes: number, partSizeBytes: number): PartRange[] {
	if (sizeBytes <= 0) throw new Error("cannot upload an empty file");
	if (partSizeBytes <= 0) throw new Error(`invalid part size ${partSizeBytes}`);
	const count = Math.ceil(sizeBytes / partSizeBytes);
	if (count > MAX_PARTS) throw new Error(`${count} parts exceeds the multipart limit of ${MAX_PARTS}`);
	return Array.from({ length: count }, (_, i) => partRange(i + 1, partSizeBytes, sizeBytes));
}

/**
 * The part size to ask the server for, in whole MiB: sizeBytes / 1000,
 * between 8 and 32 MiB (a 148 MB review copy is 18 parts, a 6.3 GB FX3 clip
 * 753, a 60 GB one 1,789); smaller for a file under CONCURRENCY parts, so
 * every slot gets one, down to R2's 5 MiB (a 20 MB review copy is 4 parts);
 * never more than 10,000 parts.
 */
export function choosePartSize(sizeBytes: number): number {
	const mib = (n: number) => Math.ceil(n / MiB) * MiB;
	const target = Math.min(
		MAX_CLIENT_PART_BYTES,
		Math.max(MIN_CLIENT_PART_BYTES, mib(sizeBytes / TARGET_PARTS)),
	);
	const spread = Math.max(MIN_PART_SIZE_BYTES, mib(sizeBytes / CONCURRENCY));
	return Math.max(Math.min(target, spread), mib(sizeBytes / MAX_PARTS));
}

export function pendingParts(partCount: number, etags: Record<string, string>): number[] {
	const pending: number[] = [];
	for (let n = 1; n <= partCount; n++) if (!etags[n]) pending.push(n);
	return pending;
}

const unquote = (etag: string) => etag.replace(/^W\//, "").replace(/^"|"$/g, "");

export type Reconciled = {
	etags: Record<string, string>;
	/** On the server but missing from the local state (e.g. a crash before the save). */
	adopted: number[];
	/** In the local state but not on the server; uploaded again. */
	dropped: number[];
	/** On the server with the wrong size or a different ETag; uploaded again. */
	mismatched: number[];
};

/**
 * Decides which parts still count when resuming: the server's list of parts
 * is the truth, and a part is kept only if its size is what this file's plan
 * expects and its ETag agrees with the local one (when there is one).
 */
export function reconcileParts(
	upload: Pick<RoleUpload, "partCount" | "partSizeBytes" | "sizeBytes">,
	local: Record<string, string>,
	remote: UploadPart[],
): Reconciled {
	const etags: Record<string, string> = {};
	const adopted: number[] = [];
	const mismatched: number[] = [];
	for (const part of remote) {
		const n = part.partNumber;
		if (!Number.isInteger(n) || n < 1 || n > upload.partCount) continue;
		const { start, end } = partRange(n, upload.partSizeBytes, upload.sizeBytes);
		const localEtag = local[n];
		if (part.sizeBytes !== end - start || (localEtag && unquote(localEtag) !== unquote(part.etag))) {
			mismatched.push(n);
			continue;
		}
		etags[n] = localEtag ?? part.etag;
		if (!localEtag) adopted.push(n);
	}
	const dropped = Object.keys(local)
		.map(Number)
		.filter((n) => !(n in etags) && !mismatched.includes(n));
	return {
		etags,
		adopted: adopted.sort((a, b) => a - b),
		dropped: dropped.sort((a, b) => a - b),
		mismatched,
	};
}

export function completedParts(upload: RoleUpload): { partNumber: number; etag: string }[] {
	const parts: { partNumber: number; etag: string }[] = [];
	for (let n = 1; n <= upload.partCount; n++) {
		const etag = upload.etags[n];
		if (!etag) throw new Error(`part ${n} of ${upload.partCount} has no ETag`);
		parts.push({ partNumber: n, etag });
	}
	return parts;
}

export function contentTypeFor(filename: string): string {
	const ext = filename.toLowerCase().split(".").pop();
	switch (ext) {
		case "jpg":
		case "jpeg":
			return "image/jpeg";
		case "png":
			return "image/png";
		case "webp":
			return "image/webp";
		case "mp4":
		case "m4v":
			return "video/mp4";
		case "mov":
			return "video/quicktime";
		case "mxf":
			return "application/mxf";
		case "mkv":
			return "video/x-matroska";
		default:
			return "application/octet-stream";
	}
}

// ---------------------------------------------------------------------------
// URL signing

/** Signs part URLs in batches, one request at a time, and re-signs stale ones. */
class PartSigner {
	private urls = new Map<number, { url: string; at: number }>();
	private inflight: Promise<void> | null = null;

	constructor(
		private readonly sign: (partNumbers: number[]) => Promise<{ partNumber: number; url: string }[]>,
		private readonly upcoming: () => number[],
	) {}

	private fresh(n: number): boolean {
		const hit = this.urls.get(n);
		return hit !== undefined && performance.now() - hit.at < URL_MAX_AGE_MS;
	}

	async url(n: number): Promise<string> {
		for (let ownBatch = false; ; ) {
			const hit = this.urls.get(n);
			if (hit && this.fresh(n)) return hit.url;
			if (ownBatch) throw new Error(`server did not sign part ${n}`);
			if (this.inflight) {
				await this.inflight;
				continue;
			}
			const batch = [n, ...this.upcoming().filter((p) => p !== n && !this.fresh(p))].slice(0, SIGN_BATCH);
			this.inflight = this.sign(batch)
				.then((parts) => {
					const at = performance.now();
					for (const part of parts) this.urls.set(part.partNumber, { url: part.url, at });
				})
				.finally(() => {
					this.inflight = null;
				});
			await this.inflight;
			ownBatch = true;
		}
	}

	invalidate(n: number): void {
		this.urls.delete(n);
	}
}

// ---------------------------------------------------------------------------
// Upload one role

export type RoleFile = {
	path: string;
	filename: string;
	sizeBytes: number;
	mtimeMs: number;
	/** Pixel size as shown (rotation applied), sent when the upload starts; null if unknown. */
	size?: { width: number; height: number } | null;
	/** Camera metadata (apps/cli/lib/camera.ts), sent when the upload starts and completes; null if none. */
	camera?: CameraMetadata | null;
};

export type UploadOptions = {
	/** Send files up to 100 MiB in one PUT when nothing is in progress for them. Default true. */
	allowPut?: boolean;
};

/** The server no longer knows this upload: finished, cancelled, swept after a day idle, or aborted by R2. */
function isGone(error: unknown): boolean {
	return error instanceof ApiError && (error.status === 404 || error.status === 410);
}

/** The server's record of this video's file for `role` (404 for the video propagates: wrong server or id). */
async function serverFile(api: KinemaApi, videoId: string, role: FileRole): Promise<VideoFile | undefined> {
	return (await api.listFiles(videoId)).data.find((f) => f.role === role);
}

/** A record for a file the server already holds, so it is never sent again. */
function doneRecord(file: RoleFile, method: RoleUpload["method"]): RoleUpload {
	return {
		path: file.path,
		filename: file.filename,
		contentType: contentTypeFor(file.filename),
		sizeBytes: file.sizeBytes,
		mtimeMs: file.mtimeMs,
		key: "",
		uploadId: "",
		partSizeBytes: file.sizeBytes,
		partCount: 1,
		etags: {},
		completed: true,
		...(method ? { method } : {}),
	};
}

function sameFile(remote: VideoFile, file: RoleFile): boolean {
	return remote.sizeBytes === file.sizeBytes && remote.filename === file.filename;
}

/**
 * The part size of an upload we have no plan for (the server's file record
 * doesn't carry it): the contract's part size if every listed part fits that
 * plan, else the largest listed part if they fit that. null when neither does.
 */
export function inferPartSize(sizeBytes: number, parts: UploadPart[], fallback: number): number | null {
	const fits = (partSize: number) =>
		parts.every((p) => {
			const { start, end } = partRange(p.partNumber, partSize, sizeBytes);
			return start < sizeBytes && p.sizeBytes === end - start;
		});
	const largest = Math.max(0, ...parts.map((p) => p.sizeBytes));
	// The server's own part size first: one short last part alone "fits" a wrong size too.
	for (const candidate of [fallback, largest]) if (candidate > 0 && fits(candidate)) return candidate;
	return null;
}

type Prepared = { kind: "done" } | { kind: "put" } | { kind: "multipart"; upload: RoleUpload };

/**
 * Decides how this role's file gets to the server: it is already there, it
 * continues a saved (or server-side) multipart upload, it goes in one PUT, or
 * a new multipart upload starts.
 */
async function prepare(
	api: KinemaApi,
	state: UploadState,
	role: FileRole,
	file: RoleFile,
	opts: UploadOptions,
): Promise<Prepared> {
	const videoId = state.videoId;
	if (!videoId) throw new Error("video has not been created yet");
	const saved = state.uploads[role];
	const forget = () => {
		delete state.uploads[role];
		saveState(state);
	};
	if (saved && saved.method === "put") {
		// An interrupted single PUT stored nothing; send it again.
		forget();
	} else if (
		saved &&
		(saved.sizeBytes !== file.sizeBytes || saved.mtimeMs !== file.mtimeMs || saved.path !== file.path)
	) {
		// The file changed under us (e.g. the review copy was rebuilt): its
		// parts no longer match, so start this file over.
		warn(`${role}: ${file.filename} changed since the last run; restarting its upload`);
		await api.abortUpload(saved.uploadId).catch(() => undefined);
		forget();
	} else if (saved) {
		try {
			const remote = await api.listParts(saved.uploadId);
			const result = reconcileParts(saved, saved.etags, remote.data);
			saved.etags = result.etags;
			saveState(state);
			const done = Object.keys(result.etags).length;
			const notes = [
				result.adopted.length ? `${result.adopted.length} recovered from the server` : "",
				result.dropped.length + result.mismatched.length
					? `${result.dropped.length + result.mismatched.length} to redo`
					: "",
			].filter(Boolean);
			out(
				`${role}: resuming ${file.filename}, ${done}/${saved.partCount} parts on the server` +
					`${notes.length ? ` (${notes.join(", ")})` : ""}`,
			);
			return { kind: "multipart", upload: saved };
		} catch (error) {
			if (!isGone(error)) throw error;
			// Gone: completed by an earlier run that didn't record it, or
			// cancelled, swept or aborted. The files list tells which (and a
			// missing video throws here, so a wrong server never loses the state).
			const remote = await serverFile(api, videoId, role);
			if (remote?.status === "ready" && sameFile(remote, file)) {
				saved.completed = true;
				saveState(state);
				out(`${role}: ${file.filename} is already complete on the server`);
				return { kind: "done" };
			}
			warn(`${role}: the server no longer has this upload; starting it again`);
			forget();
		}
	}

	// No usable local record. The server may still hold the file, or an upload
	// of it in progress (a crash before the state was saved, or a state file
	// that lost its record): use those rather than starting over, because a
	// new upload would abort the one in progress.
	const remote = await serverFile(api, videoId, role);
	if (remote?.status === "ready") {
		if (!sameFile(remote, file)) {
			throw new Error(
				`video ${videoId} already has a different ${role} file (${remote.filename}, ` +
					`${remote.sizeBytes ?? "?"} bytes); upload ${file.filename} as a new version or variant instead`,
			);
		}
		state.uploads[role] = doneRecord(file, remote.method === "put" ? "put" : undefined);
		saveState(state);
		out(`${role}: ${file.filename} is already on the server`);
		return { kind: "done" };
	}
	if (
		remote?.status === "uploading" &&
		remote.uploadId &&
		remote.method !== "put" &&
		remote.method !== "import" &&
		sameFile(remote, file)
	) {
		const parts = (await api.listParts(remote.uploadId).catch(() => null))?.data ?? [];
		// This CLI's own part size first, then the server's default (an older CLI's upload).
		const partSizeBytes =
			inferPartSize(file.sizeBytes, parts, choosePartSize(file.sizeBytes)) ??
			inferPartSize(file.sizeBytes, parts, PART_SIZE_BYTES);
		if (parts.length > 0 && partSizeBytes !== null) {
			const upload: RoleUpload = {
				path: file.path,
				filename: file.filename,
				contentType: contentTypeFor(file.filename),
				sizeBytes: file.sizeBytes,
				mtimeMs: file.mtimeMs,
				key: "",
				uploadId: remote.uploadId,
				partSizeBytes,
				partCount: Math.ceil(file.sizeBytes / partSizeBytes),
				etags: {},
				completed: false,
			};
			upload.etags = reconcileParts(upload, {}, parts).etags;
			state.uploads[role] = upload;
			saveState(state);
			out(
				`${role}: continuing the upload of ${file.filename} already on the server, ` +
					`${Object.keys(upload.etags).length}/${upload.partCount} parts there`,
			);
			return { kind: "multipart", upload };
		}
	}

	const partSizeBytes = choosePartSize(file.sizeBytes);
	// One part either way: a single PUT is one request instead of four.
	if ((opts.allowPut ?? true) && file.sizeBytes <= Math.min(putMaxBytes(), partSizeBytes))
		return { kind: "put" };

	const body = {
		filename: file.filename,
		contentType: contentTypeFor(file.filename),
		sizeBytes: file.sizeBytes,
		partSizeBytes,
	};
	// The size only informs the server's 4K check, and the camera is metadata:
	// neither is worth failing the upload over if the server won't take it.
	const withCamera = file.camera ? { ...body, camera: file.camera } : body;
	const candidates = [file.size ? { ...withCamera, ...file.size } : withCamera, withCamera, body];
	const startBody = candidates.find((b) => startUploadBody.safeParse(b).success) ?? body;
	// A server that predates partSizeBytes ignores it and answers with its own
	// part size; the plan below follows the answer either way.
	const { upload: started } = await api.startUpload(videoId, role, startBody);
	const planned = planParts(file.sizeBytes, started.partSizeBytes).length;
	if (planned !== started.partCount) {
		throw new Error(
			`server planned ${started.partCount} parts, expected ${planned} for ${file.sizeBytes} bytes`,
		);
	}
	const upload: RoleUpload = {
		path: file.path,
		filename: file.filename,
		contentType: contentTypeFor(file.filename),
		sizeBytes: file.sizeBytes,
		mtimeMs: file.mtimeMs,
		key: started.key,
		uploadId: started.uploadId,
		partSizeBytes: started.partSizeBytes,
		partCount: started.partCount,
		etags: {},
		completed: false,
		method: "multipart",
	};
	state.uploads[role] = upload;
	saveState(state);
	return { kind: "multipart", upload };
}

/**
 * Files up to this size go in one PUT. KINEMA_UPLOAD_PUT_MAX_BYTES lowers it
 * (0: always multipart): the bench's local-dev runs need that, because a
 * single PUT there lands in miniflare's R2, where Mux can't fetch it.
 */
export function putMaxBytes(env: Record<string, string | undefined> = process.env): number {
	const raw = env.KINEMA_UPLOAD_PUT_MAX_BYTES?.trim();
	const n = raw ? Number(raw) : Number.NaN;
	return Number.isFinite(n) && n >= 0 ? Math.min(n, MAX_PUT_UPLOAD_BYTES) : MAX_PUT_UPLOAD_BYTES;
}

const PUT_ATTEMPTS = 5;

export async function sha256Hex(blob: Blob): Promise<string> {
	const hasher = new Bun.CryptoHasher("sha256");
	for await (const chunk of blob.stream()) hasher.update(chunk);
	return hasher.digest("hex");
}

/** Sends a file of at most 100 MiB in one request, and records it in the state. */
export async function putRole(
	api: KinemaApi,
	state: UploadState,
	role: FileRole,
	file: RoleFile,
): Promise<void> {
	const videoId = state.videoId;
	if (!videoId) throw new Error("video has not been created yet");
	await putWhole(api, videoId, role, file);
	state.uploads[role] = doneRecord(file, "put");
	saveState(state);
}

/**
 * A PUT carries no camera metadata, so it follows as PATCH
 * /videos/:id/files/:role (needs videos:write). Metadata never fails an
 * upload: a refusal is a warning.
 */
async function sendCamera(
	api: KinemaApi,
	videoId: string,
	role: FileRole,
	camera: CameraMetadata,
): Promise<void> {
	try {
		await api.updateFile(videoId, role, { camera });
	} catch (error) {
		warn(`${role}: couldn't save the camera metadata (${error instanceof Error ? error.message : error})`);
	}
}

/**
 * PUT /videos/:id/files/:role with the whole file (≤ 100 MiB); storage
 * verifies its SHA-256. The file is read once, into memory, and hashed there.
 */
export async function putWhole(
	api: KinemaApi,
	videoId: string,
	role: FileRole,
	file: Pick<RoleFile, "path" | "filename" | "sizeBytes" | "camera">,
): Promise<{ video: Video }> {
	const bytes = new Uint8Array(await Bun.file(file.path).arrayBuffer());
	if (bytes.length !== file.sizeBytes) {
		throw new Error(`${file.path} is ${bytes.length} bytes, expected ${file.sizeBytes}; did it change?`);
	}
	const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
	const blob = new Blob([bytes]);
	status(`${role.padEnd(6)} ${file.filename}  sending ${formatBytes(file.sizeBytes)} in one request`);
	const started = performance.now();
	let res: { video: Video } | null = null;
	for (let attempt = 1; ; attempt++) {
		try {
			res = await api.putFile(videoId, role, {
				data: blob,
				filename: file.filename,
				contentType: contentTypeFor(file.filename),
				sha256,
			});
			break;
		} catch (error) {
			// An earlier attempt landed even though its response was lost.
			if (attempt > 1 && error instanceof ApiError && error.code === "file_exists") break;
			const retryable =
				!(error instanceof ApiError) || error.status >= 500 || error.status === 408 || error.status === 429;
			if (!retryable || attempt >= PUT_ATTEMPTS) {
				endStatus();
				throw error;
			}
			const delay = backoffMs(attempt);
			warn(
				`${role}: PUT attempt ${attempt} failed (${error}); retrying in ${formatCompactDuration(delay / 1000)}`,
			);
			await Bun.sleep(delay);
		}
	}
	endStatus();
	const seconds = (performance.now() - started) / 1000;
	out(
		`${role.padEnd(6)} ${file.filename}  ${formatBytes(file.sizeBytes)} in one request in ` +
			`${formatCompactDuration(seconds)} (${formatRate(file.sizeBytes / Math.max(seconds, 0.001))})`,
	);
	if (file.camera) await sendCamera(api, videoId, role, file.camera);
	return res ?? (await api.getVideo(videoId));
}

/** Completing fails with these when storage disagrees with our parts; re-checking fixes it. */
const REDO_CODES = new Set(["incomplete_upload", "etag_mismatch", "part_size_mismatch"]);

export async function uploadRole(
	api: KinemaApi,
	state: UploadState,
	role: FileRole,
	file: RoleFile,
	opts: UploadOptions = {},
): Promise<void> {
	if (state.uploads[role]?.completed) return;
	const prepared = await prepare(api, state, role, file, opts);
	if (prepared.kind === "done") return;
	if (prepared.kind === "put") return await putRole(api, state, role, file);
	const upload = prepared.upload;
	const videoId = state.videoId as string;
	for (let round = 1; ; round++) {
		await sendParts(api, state, role, upload);
		try {
			await api.completeUpload(upload.uploadId, completedParts(upload), {
				...(upload.sha256 ? { sha256: upload.sha256 } : {}),
				...(file.camera && cameraMetadataSchema.safeParse(file.camera).success
					? { camera: file.camera }
					: {}),
			});
			break;
		} catch (error) {
			if (isGone(error)) {
				// Completed by an attempt whose response was lost?
				const remote = await serverFile(api, videoId, role);
				if (remote?.status === "ready") break;
			}
			if (round >= 2 || !(error instanceof ApiError && REDO_CODES.has(error.code))) throw error;
			warn(`${role}: storage disagrees with the saved parts (${error.message}); checking them again`);
			upload.etags = reconcileParts(upload, upload.etags, (await api.listParts(upload.uploadId)).data).etags;
			saveState(state);
		}
	}
	upload.completed = true;
	saveState(state);
}

/** Hashes `bytes` in slices, yielding between them so in-flight uploads aren't starved. */
async function hashBytes(hasher: ResumableSha256, bytes: Uint8Array): Promise<void> {
	const SLICE = 4 * MiB;
	for (let offset = 0; offset < bytes.length; offset += SLICE) {
		hasher.update(bytes.subarray(offset, offset + SLICE));
		if (offset + SLICE < bytes.length) await new Promise((resolve) => setImmediate(resolve));
	}
}

/**
 * The hash to continue for this upload: its checkpoint, a fresh one when no
 * part has been sent yet, or null when parts went up without one (a state
 * file from an older CLI, or an upload adopted from the server): those bytes
 * would have to be read again, so that upload completes without a sha256.
 */
async function hashFor(upload: RoleUpload): Promise<ResumableSha256 | null> {
	if (upload.sha256) return null;
	if (upload.hash) return resumableSha256(upload.hash.state);
	if (Object.keys(upload.etags).length > 0) return null;
	const hasher = await resumableSha256();
	upload.hash = { through: 0, state: hasher.save() };
	return hasher;
}

/**
 * Reads the parts in order, hashing each, and PUTs the ones the upload still
 * lacks, CONCURRENCY at a time, saving the state after each. Parts already
 * uploaded past the hash checkpoint (a crash between a part landing and the
 * state being saved; at most CONCURRENCY of them) are read to hash, not sent.
 */
async function sendParts(
	api: KinemaApi,
	state: UploadState,
	role: FileRole,
	upload: RoleUpload,
): Promise<void> {
	const pending = pendingParts(upload.partCount, upload.etags);
	const hasher = await hashFor(upload);
	const hashFrom = upload.hash && hasher ? upload.hash.through + 1 : Number.POSITIVE_INFINITY;
	const order: number[] = [];
	const isPending = new Set(pending);
	for (let n = 1; n <= upload.partCount; n++) if (isPending.has(n) || n >= hashFrom) order.push(n);
	if (order.length === 0) return;
	const blob = Bun.file(upload.path);
	// Parts not yet handed to a slot, in order: what the signer signs ahead.
	const queue = [...pending];

	const signer = new PartSigner(
		async (partNumbers) =>
			(
				await api.signParts(
					upload.uploadId,
					partNumbers.sort((a, b) => a - b),
				)
			).parts,
		() => queue,
	);

	const sizeOf = (n: number) => {
		const { start, end } = partRange(n, upload.partSizeBytes, upload.sizeBytes);
		return end - start;
	};
	let uploadedBytes = Object.keys(upload.etags).reduce((sum, n) => sum + sizeOf(Number(n)), 0);
	const meter = new RateMeter();
	const report = () => {
		const done = Object.keys(upload.etags).length;
		status(
			`${role.padEnd(6)} ${upload.filename}  ${done}/${upload.partCount} parts  ` +
				`${formatPercent(uploadedBytes / upload.sizeBytes)}  ` +
				`${formatBytes(uploadedBytes)} / ${formatBytes(upload.sizeBytes)}  ` +
				`${formatRate(meter.rate())}  ETA ${formatCompactDuration(meter.eta(upload.sizeBytes - uploadedBytes))}`,
		);
	};

	const putPart = async (n: number, bytes: Uint8Array<ArrayBuffer>): Promise<string> => {
		for (let attempt = 1; ; attempt++) {
			try {
				const url = await signer.url(n);
				const res = await fetch(url, {
					method: "PUT",
					body: bytes,
					signal: AbortSignal.timeout(PART_TIMEOUT_MS),
				});
				if (!res.ok) {
					// 403 is usually an expired or rejected signature; sign again.
					if (res.status === 400 || res.status === 403) signer.invalidate(n);
					throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
				}
				const etag = res.headers.get("etag");
				if (!etag) throw new Error("R2 returned no ETag");
				return etag;
			} catch (error) {
				// The upload itself is gone (cancelled or swept): retrying parts won't help.
				if (isGone(error) || attempt >= PART_ATTEMPTS)
					throw attempt >= PART_ATTEMPTS
						? new Error(`part ${n} failed after ${attempt} attempts: ${error}`)
						: error;
				const delay = backoffMs(attempt);
				warn(
					`part ${n} attempt ${attempt} failed (${error}); retrying in ${formatCompactDuration(delay / 1000)}`,
				);
				await Bun.sleep(delay);
			}
		}
	};

	report();
	let failure: unknown = null;
	const inflight = new Set<Promise<void>>();
	try {
		for (const n of order) {
			const send = isPending.has(n);
			// A free slot before reading, so at most CONCURRENCY + 1 parts are in memory.
			while (send && inflight.size >= CONCURRENCY && failure === null) await Promise.race(inflight);
			if (failure !== null) break;
			const { start, end } = partRange(n, upload.partSizeBytes, upload.sizeBytes);
			const bytes = new Uint8Array(await blob.slice(start, end).arrayBuffer());
			if (bytes.length !== end - start) {
				throw new Error(`read ${bytes.length} bytes of part ${n} of ${upload.path}, expected ${end - start}`);
			}
			if (hasher && upload.hash && n === upload.hash.through + 1) {
				await hashBytes(hasher, bytes);
				upload.hash = { through: n, state: hasher.save() };
			}
			if (!send) continue;
			queue.splice(queue.indexOf(n), 1);
			const task: Promise<void> = putPart(n, bytes)
				.then((etag) => {
					upload.etags[n] = etag;
					saveState(state);
					uploadedBytes += sizeOf(n);
					meter.add(sizeOf(n));
					report();
				})
				.catch((error: unknown) => {
					failure ??= error;
				})
				.finally(() => inflight.delete(task));
			inflight.add(task);
		}
	} catch (error) {
		failure ??= error;
	}
	await Promise.all(inflight);
	endStatus();
	if (failure !== null) {
		saveState(state);
		throw failure;
	}
	if (hasher && upload.hash?.through === upload.partCount) {
		upload.sha256 = hasher.digestHex();
		delete upload.hash;
	}
	saveState(state);
}
