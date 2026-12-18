// Adapted from pingdotgg/lawn (MIT)
//
// Resumable multipart uploads from the browser straight to R2. The Worker only
// starts, signs, lists and completes; the bytes go to R2 over presigned
// UploadPart URLs (Workers cap request bodies at 100 MB). Parts are
// PART_SIZE_BYTES, six PUTs run at once, each retries with backoff (and waits
// out an offline spell without spending attempts), and every finished part is
// saved to IndexedDB so a closed tab picks up where it stopped.
import { ApiRequestError, api } from "#/lib/api.ts";
import { hostMutationHeaders } from "#/lib/standalone.ts";
import { formatBytes } from "#/lib/upload/format.ts";
import {
	deleteResumeSession,
	fileKeyOf,
	findResumeSessionsForFile,
	loadResumeSession,
	type ResumeSession,
	saveResumeSession,
	sessionId,
	sessionMatchesFile,
	type UploadIntent,
} from "#/lib/upload/resume-db.ts";
import {
	type FileRole,
	type ListResponse,
	MAX_FILE_SIZE_BYTES,
	type ResolutionTier,
	type Upload,
	type Video,
	type VideoKind,
} from "#shared/contract.ts";
import { photoType } from "#shared/photos.ts";

type UploadPart = { partNumber: number; etag: string; sizeBytes: number };
type SignedParts = { parts: { partNumber: number; url: string }[] };

export const PART_UPLOAD_CONCURRENCY = 6;
/** Parts signed per request; small enough that a URL is used well inside its hour. */
const SIGN_BATCH_SIZE = 24;
const MAX_ATTEMPTS = 5;
const RETRY_BASE_DELAY_MS = 750;
const PROGRESS_INTERVAL_MS = 200;
const SPEED_SAMPLE_INTERVAL_MS = 250;
const SPEED_WINDOW_MS = 8_000;
/** How long to wait for the browser to read a file's pixel size before uploading without it. */
const PROBE_TIMEOUT_MS = 5_000;

/**
 * The file's pixel size, read from its metadata by a detached <video>. Browsers
 * can't open many camera originals (H.264 4:2:2, ProRes), so this resolves
 * null on an error, a zero size or after PROBE_TIMEOUT_MS; the upload goes
 * ahead without the size either way.
 */
export function probeVideoSize(file: File): Promise<{ width: number; height: number } | null> {
	return new Promise((resolve) => {
		const url = URL.createObjectURL(file);
		const video = document.createElement("video");
		let timer: ReturnType<typeof setTimeout> | undefined;
		const finish = (size: { width: number; height: number } | null) => {
			clearTimeout(timer);
			video.onloadedmetadata = null;
			video.onerror = null;
			video.removeAttribute("src");
			video.load();
			URL.revokeObjectURL(url);
			resolve(size);
		};
		timer = setTimeout(() => finish(null), PROBE_TIMEOUT_MS);
		video.preload = "metadata";
		video.muted = true;
		video.onloadedmetadata = () => {
			const { videoWidth: width, videoHeight: height } = video;
			finish(width > 0 && height > 0 && width <= 16_384 && height <= 16_384 ? { width, height } : null);
		};
		video.onerror = () => finish(null);
		video.src = url;
	});
}

export type UploadProgress = {
	uploadedBytes: number;
	totalBytes: number;
	/** 0..1 */
	fraction: number;
	/** Rolling average over the last few seconds. */
	bytesPerSecond: number;
	etaSeconds: number | null;
	/** True when this run picked up parts an earlier run had already sent. */
	resumed: boolean;
};

export type StartBrowserUploadArgs = {
	videoId: string;
	role: FileRole;
	file: File;
	onProgress?: (progress: UploadProgress) => void;
	signal?: AbortSignal;
	/** Stored with the resume session so createVideoAndUpload can find this video again. */
	intent?: UploadIntent;
};

export class UploadCancelledError extends Error {
	constructor() {
		super("Upload cancelled");
		this.name = "AbortError";
	}
}

export function isUploadCancelled(error: unknown) {
	return (
		error instanceof UploadCancelledError || (error instanceof DOMException && error.name === "AbortError")
	);
}

class PartUploadError extends Error {
	constructor(
		message: string,
		readonly status?: number,
	) {
		super(message);
		this.name = "PartUploadError";
	}
}

function filesPath(videoId: string, role: FileRole) {
	return `/api/videos/${encodeURIComponent(videoId)}/files/${role}`;
}

function uploadPath(uploadId: string) {
	return `/api/uploads/${encodeURIComponent(uploadId)}`;
}

const CONTENT_TYPES: Record<string, string> = {
	mp4: "video/mp4",
	m4v: "video/x-m4v",
	mov: "video/quicktime",
	mxf: "application/mxf",
	mkv: "video/x-matroska",
	webm: "video/webm",
	avi: "video/x-msvideo",
};

function contentTypeOf(file: File) {
	const photo = photoType(file);
	if (photo) return photo;
	if (file.type) return file.type;
	const extension = file.name.split(".").pop()?.toLowerCase() ?? "";
	return CONTENT_TYPES[extension] ?? "application/octet-stream";
}

function partRange(fileSize: number, partSizeBytes: number, partNumber: number) {
	const start = (partNumber - 1) * partSizeBytes;
	return { start, end: Math.min(start + partSizeBytes, fileSize) };
}

function sortedParts(completed: ReadonlyMap<number, string>) {
	return [...completed.entries()]
		.sort(([a], [b]) => a - b)
		.map(([partNumber, etag]) => ({ partNumber, etag }));
}

function chunk<T>(items: readonly T[], size: number) {
	const chunks: T[][] = [];
	for (let index = 0; index < items.length; index += size) chunks.push(items.slice(index, index + size));
	return chunks;
}

function throwIfCancelled(signal: AbortSignal) {
	if (signal.aborted) throw new UploadCancelledError();
}

function isRetryable(error: unknown) {
	if (error instanceof PartUploadError) {
		const status = error.status;
		return status === undefined || status === 403 || status === 408 || status === 429 || status >= 500;
	}
	if (error instanceof ApiRequestError) {
		return error.status === 408 || error.status === 429 || error.status >= 500;
	}
	// fetch() rejects with a TypeError on network failure.
	return error instanceof TypeError;
}

function waitForOnline(signal: AbortSignal) {
	if (typeof navigator === "undefined" || navigator.onLine) return Promise.resolve();
	return new Promise<void>((resolve, reject) => {
		const done = () => {
			window.removeEventListener("online", done);
			signal.removeEventListener("abort", cancel);
			resolve();
		};
		const cancel = () => {
			window.removeEventListener("online", done);
			reject(new UploadCancelledError());
		};
		window.addEventListener("online", done);
		signal.addEventListener("abort", cancel, { once: true });
	});
}

function waitForRetry(attempt: number, signal: AbortSignal) {
	const jitter = Math.floor(Math.random() * RETRY_BASE_DELAY_MS);
	const delayMs = RETRY_BASE_DELAY_MS * 2 ** (attempt - 1) + jitter;
	return new Promise<void>((resolve, reject) => {
		const timeout = window.setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, delayMs);
		const onAbort = () => {
			window.clearTimeout(timeout);
			reject(new UploadCancelledError());
		};
		if (signal.aborted) {
			onAbort();
			return;
		}
		signal.addEventListener("abort", onAbort, { once: true });
	}).then(() => waitForOnline(signal));
}

/** Runs an API call, retrying network failures, 408, 429 and 5xx with backoff. */
async function withRetry<T>(run: () => Promise<T>, signal: AbortSignal): Promise<T> {
	for (let attempt = 1; ; attempt += 1) {
		throwIfCancelled(signal);
		try {
			return await run();
		} catch (error) {
			if (signal.aborted) throw new UploadCancelledError();
			if (!isRetryable(error) || attempt >= MAX_ATTEMPTS) throw error;
			await waitForRetry(attempt, signal);
		}
	}
}

/** One PUT to R2. Resolves with the part's ETag, which the bucket's CORS rule exposes. */
export async function putPart(
	url: string,
	blob: Blob,
	signal: AbortSignal,
	onLoaded: (loaded: number) => void,
) {
	const headers = await hostMutationHeaders(url, "PUT", signal);
	return new Promise<string>((resolve, reject) => {
		const xhr = new XMLHttpRequest();
		let settled = false;
		const settle = (run: () => void) => {
			if (settled) return;
			settled = true;
			signal.removeEventListener("abort", onAbort);
			run();
		};
		const onAbort = () => {
			xhr.abort();
			settle(() => reject(new UploadCancelledError()));
		};
		if (signal.aborted) {
			onAbort();
			return;
		}
		signal.addEventListener("abort", onAbort, { once: true });

		xhr.upload.addEventListener("progress", (event) => {
			if (event.lengthComputable && !settled) onLoaded(event.loaded);
		});
		xhr.addEventListener("load", () => {
			if (xhr.status >= 200 && xhr.status < 300) {
				const etag = xhr.getResponseHeader("ETag")?.trim();
				if (!etag) {
					// Not retryable: the bucket's CORS rule isn't exposing ETag.
					settle(() => reject(new Error("R2 accepted a part but didn’t expose its ETag (check CORS).")));
					return;
				}
				settle(() => resolve(etag));
				return;
			}
			settle(() => reject(new PartUploadError(`Part upload failed (${xhr.status})`, xhr.status)));
		});
		xhr.addEventListener("error", () => {
			settle(() => reject(new PartUploadError("Part upload failed: network error")));
		});
		xhr.addEventListener("timeout", () => {
			settle(() => reject(new PartUploadError("Part upload timed out")));
		});
		xhr.addEventListener("abort", () => {
			settle(() => reject(new UploadCancelledError()));
		});
		xhr.open("PUT", url);
		for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
		// A sliced Blob has no type, so no Content-Type header goes out and the
		// presigned signature (which doesn't cover one) stays valid.
		xhr.send(blob);
	});
}

function createProgressReporter(
	totalBytes: number,
	resumed: boolean,
	onProgress: ((progress: UploadProgress) => void) | undefined,
) {
	const samples: { at: number; bytes: number }[] = [];
	let lastEmitAt = 0;
	return (uploadedBytes: number, force = false) => {
		const now = performance.now();
		const last = samples[samples.length - 1];
		if (!last || now - last.at >= SPEED_SAMPLE_INTERVAL_MS) samples.push({ at: now, bytes: uploadedBytes });
		while (samples.length > 2 && now - (samples[0]?.at ?? now) > SPEED_WINDOW_MS) samples.shift();
		if (!onProgress || (!force && now - lastEmitAt < PROGRESS_INTERVAL_MS)) return;
		lastEmitAt = now;
		const first = samples[0] ?? { at: now, bytes: uploadedBytes };
		const elapsedSeconds = (now - first.at) / 1000;
		const bytesPerSecond =
			elapsedSeconds >= 1 ? Math.max(0, (uploadedBytes - first.bytes) / elapsedSeconds) : 0;
		const remaining = Math.max(0, totalBytes - uploadedBytes);
		onProgress({
			uploadedBytes,
			totalBytes,
			fraction: totalBytes > 0 ? Math.min(1, uploadedBytes / totalBytes) : 1,
			bytesPerSecond,
			etaSeconds: bytesPerSecond > 0 ? Math.ceil(remaining / bytesPerSecond) : null,
			resumed,
		});
	};
}

type Plan = { session: ResumeSession; completed: Map<number, string>; resumed: boolean };

/** Picks up a saved session (trusting only the parts R2 lists) or starts a new multipart upload. */
async function resumeOrStart(args: StartBrowserUploadArgs, signal: AbortSignal): Promise<Plan> {
	const { videoId, role, file } = args;

	let saved = await loadResumeSession(videoId, role);
	if (saved && !sessionMatchesFile(saved, file)) {
		await deleteResumeSession(videoId, role);
		saved = undefined;
	}
	if (saved) {
		const session = saved;
		try {
			const listed = await withRetry(
				() => api<ListResponse<UploadPart>>(`${uploadPath(session.uploadId)}/parts`, { signal }),
				signal,
			);
			const completed = new Map<number, string>();
			for (const part of listed.data) {
				if (part.partNumber < 1 || part.partNumber > session.partCount) continue;
				const { start, end } = partRange(file.size, session.partSizeBytes, part.partNumber);
				if (part.sizeBytes === end - start) completed.set(part.partNumber, part.etag);
			}
			return { session, completed, resumed: completed.size > 0 };
		} catch (error) {
			if (signal.aborted) throw new UploadCancelledError();
			// A 4xx means the multipart upload is gone (aborted, expired or
			// replaced), so start over. Anything else is worth surfacing.
			if (!(error instanceof ApiRequestError && error.status >= 400 && error.status < 500)) throw error;
			await deleteResumeSession(videoId, role);
		}
	}

	let size: { width: number; height: number } | null;
	if (photoType(file)) {
		const image = await createImageBitmap(file);
		const { width, height } = image;
		image.close();
		size = width <= 16384 && height <= 16384 ? { width, height } : null;
	} else size = await probeVideoSize(file);
	if (signal.aborted) throw new UploadCancelledError();
	/* One key for every retry of this start: a retry whose first try landed
	   gets that upload back instead of starting a second one. */
	const idempotencyKey = crypto.randomUUID();
	const { upload: started } = await withRetry(
		() =>
			api<{ upload: Upload }>(`${filesPath(videoId, role)}/uploads`, {
				body: {
					filename: file.name,
					contentType: contentTypeOf(file),
					sizeBytes: file.size,
					...(size ?? {}),
				},
				signal,
				idempotencyKey,
			}),
		signal,
	);
	if (started.partCount !== Math.ceil(file.size / started.partSizeBytes)) {
		throw new Error("The server planned a different number of parts than this file needs.");
	}
	const session: ResumeSession = {
		id: sessionId(videoId, role),
		videoId,
		role,
		intent: args.intent ?? null,
		fileKey: fileKeyOf(file),
		fileName: file.name,
		fileSize: file.size,
		fileLastModified: file.lastModified,
		key: started.key,
		uploadId: started.uploadId,
		partSizeBytes: started.partSizeBytes,
		partCount: started.partCount,
		completedParts: [],
		updatedAt: Date.now(),
	};
	await saveResumeSession(session);
	return { session, completed: new Map(), resumed: false };
}

/**
 * Uploads `file` as the video's `role` file, resuming a saved session for the
 * same file when R2 still has it. Resolves once the Worker has completed the
 * multipart upload. Rejects with UploadCancelledError when `signal` aborts; the
 * resume session is kept, so calling this again with the same file continues.
 */
export async function startBrowserUpload(args: StartBrowserUploadArgs): Promise<void> {
	const { videoId, role, file } = args;
	const signal = args.signal ?? new AbortController().signal;
	if (file.size <= 0) throw new Error("This file is empty.");
	if (file.size > MAX_FILE_SIZE_BYTES) {
		throw new Error(`This file is larger than the ${formatBytes(MAX_FILE_SIZE_BYTES)} limit.`);
	}
	throwIfCancelled(signal);

	const { session, completed, resumed } = await resumeOrStart(args, signal);
	const base = uploadPath(session.uploadId);
	const report = createProgressReporter(file.size, resumed, args.onProgress);
	const pending = Array.from({ length: session.partCount }, (_, index) => index + 1).filter(
		(partNumber) => !completed.has(partNumber),
	);
	let doneBytes = 0;
	for (const partNumber of completed.keys()) {
		const { start, end } = partRange(file.size, session.partSizeBytes, partNumber);
		doneBytes += end - start;
	}
	const inFlight = new Map<number, number>();
	const currentBytes = () => {
		let sum = doneBytes;
		for (const loaded of inFlight.values()) sum += loaded;
		return Math.min(file.size, sum);
	};
	report(doneBytes, true);

	// Workers stop on the first hard error; the caller's signal stops them too.
	const controller = new AbortController();
	const stop = () => controller.abort();
	signal.addEventListener("abort", stop, { once: true });

	const signedUrls = new Map<number, string>();
	const batches = chunk(pending, SIGN_BATCH_SIZE);
	const batchRequests = new Map<number, Promise<void>>();
	const signBatch = (batchIndex: number) => {
		const batch = batches[batchIndex];
		if (!batch) return Promise.resolve();
		let request = batchRequests.get(batchIndex);
		if (!request) {
			request = withRetry(
				() =>
					api<SignedParts>(`${base}/parts`, {
						body: { partNumbers: batch },
						signal: controller.signal,
					}),
				controller.signal,
			).then(
				(signed) => {
					for (const part of signed.parts) signedUrls.set(part.partNumber, part.url);
				},
				(error: unknown) => {
					batchRequests.delete(batchIndex);
					throw error;
				},
			);
			batchRequests.set(batchIndex, request);
		}
		return request;
	};
	const resign = async (partNumber: number) => {
		const signed = await withRetry(
			() =>
				api<SignedParts>(`${base}/parts`, {
					body: { partNumbers: [partNumber] },
					signal: controller.signal,
				}),
			controller.signal,
		);
		const url = signed.parts.find((part) => part.partNumber === partNumber)?.url;
		if (!url) throw new Error(`The server didn’t sign part ${partNumber}.`);
		signedUrls.set(partNumber, url);
		return url;
	};

	const uploadPart = async (partNumber: number, blob: Blob) => {
		for (let attempt = 1; ; attempt += 1) {
			const url = signedUrls.get(partNumber) ?? (await resign(partNumber));
			try {
				return await putPart(url, blob, controller.signal, (loaded) => {
					inFlight.set(partNumber, Math.min(loaded, blob.size));
					report(currentBytes());
				});
			} catch (error) {
				if (controller.signal.aborted) throw new UploadCancelledError();
				if (!isRetryable(error) || attempt >= MAX_ATTEMPTS) throw error;
				inFlight.set(partNumber, 0);
				// 403 is almost always an expired signature.
				if (error instanceof PartUploadError && error.status === 403) signedUrls.delete(partNumber);
				await waitForRetry(attempt, controller.signal);
			}
		}
	};

	let saveChain = Promise.resolve();
	const persist = () => {
		const snapshot: ResumeSession = { ...session, completedParts: sortedParts(completed) };
		saveChain = saveChain.then(() => saveResumeSession(snapshot));
	};

	let nextIndex = 0;
	let firstError: unknown = null;
	const runner = async () => {
		while (!controller.signal.aborted) {
			const index = nextIndex;
			nextIndex += 1;
			const partNumber = pending[index];
			if (partNumber === undefined) return;
			const batchIndex = Math.floor(index / SIGN_BATCH_SIZE);
			await signBatch(batchIndex);
			// Sign the next batch halfway through this one, so workers never wait on it.
			if (index % SIGN_BATCH_SIZE === SIGN_BATCH_SIZE / 2) signBatch(batchIndex + 1).catch(() => {});
			const { start, end } = partRange(file.size, session.partSizeBytes, partNumber);
			const etag = await uploadPart(partNumber, file.slice(start, end));
			inFlight.delete(partNumber);
			signedUrls.delete(partNumber);
			completed.set(partNumber, etag);
			doneBytes += end - start;
			report(currentBytes(), true);
			persist();
		}
	};
	await Promise.all(
		Array.from({ length: Math.min(PART_UPLOAD_CONCURRENCY, pending.length) }, () =>
			runner().catch((error: unknown) => {
				if (firstError === null) firstError = error;
				controller.abort();
			}),
		),
	);
	signal.removeEventListener("abort", stop);
	await saveChain;
	throwIfCancelled(signal);
	if (firstError !== null) throw firstError;
	if (completed.size !== session.partCount) {
		throw new Error("Some parts didn’t upload. Retry to send them.");
	}

	try {
		await withRetry(
			() => api<{ video: Video }>(`${base}/complete`, { body: { parts: sortedParts(completed) }, signal }),
			signal,
		);
	} catch (error) {
		// A retried complete can 4xx because the first one landed and only its
		// response was lost. If the file is ready, that's success.
		if (!(error instanceof ApiRequestError && error.status >= 400 && error.status < 500)) throw error;
		const { video } = await api<{ video: Video }>(`/api/videos/${encodeURIComponent(videoId)}`, { signal });
		if (video[role].status !== "ready") throw error;
	}
	await deleteResumeSession(videoId, role);
	report(file.size, true);
}

/** Aborts the multipart upload on R2 and forgets the local resume session. Best effort. */
export async function abortBrowserUpload(videoId: string, role: FileRole) {
	const saved = await loadResumeSession(videoId, role);
	await deleteResumeSession(videoId, role);
	try {
		/* The session knows the upload; without one, the video's file does. */
		const uploadId =
			saved?.uploadId ??
			(await api<{ video: Video }>(`/api/videos/${encodeURIComponent(videoId)}`)).video[role].uploadId;
		if (uploadId) await api<{ video: Video }>(uploadPath(uploadId), { method: "DELETE" });
	} catch {}
}

export type CreateVideoAndUploadArgs = {
	folderId: string;
	file: File;
	kind: VideoKind;
	title: string;
	resolutionTier: ResolutionTier;
	/** A video id: create a new version on top of its stack (cuts only). */
	versionOf?: string | null;
	/** A video id: create a new variant at its version (cuts only); needs `variant`. */
	variantOf?: string | null;
	/** The new version's or variant's label, e.g. "Steel blue". */
	variant?: string | null;
	onProgress?: (progress: UploadProgress) => void;
	/** Aborting pauses (the resume session is kept); use cancel() to discard. */
	signal?: AbortSignal;
};

export type CreatedUpload = {
	videoId: string;
	/** The video as created (or found again, when `resumed`). */
	video: Video;
	/** True when an interrupted upload of this same file into this folder was picked up. */
	resumed: boolean;
	/** Settles when the source file is complete on R2 (Mux ingest follows server-side). */
	done: Promise<void>;
	/** Stops the upload, aborts it on R2 and deletes the video. */
	cancel: () => Promise<void>;
};

async function findResumableVideo(file: File, intent: UploadIntent) {
	for (const session of await findResumeSessionsForFile(file)) {
		const saved = session.intent;
		if (session.role !== "source" || !saved) continue;
		if (
			saved.folderId !== intent.folderId ||
			saved.kind !== intent.kind ||
			(saved.versionOf ?? null) !== intent.versionOf ||
			(saved.variantOf ?? null) !== intent.variantOf ||
			(saved.variant ?? null) !== intent.variant
		) {
			continue;
		}
		try {
			const { video } = await api<{ video: Video }>(`/api/videos/${encodeURIComponent(session.videoId)}`);
			if (video.folderId === intent.folderId && video.source.status !== "ready") return video;
		} catch (error) {
			if (error instanceof ApiRequestError && error.status === 404) {
				await deleteResumeSession(session.videoId, session.role);
			}
		}
	}
	return null;
}

/** POST /videos, /videos/:id/versions or /videos/:id/variants, as the intent says. */
async function createVideo(intent: UploadIntent, signal: AbortSignal | undefined) {
	const init = { signal, idempotencyKey: crypto.randomUUID() };
	const variant = intent.variant ?? undefined;
	if (intent.variantOf && variant) {
		return api<{ video: Video }>(`/api/videos/${encodeURIComponent(intent.variantOf)}/variants`, {
			...init,
			body: { variant, title: intent.title, resolutionTier: intent.resolutionTier },
		});
	}
	if (intent.versionOf) {
		return api<{ video: Video }>(`/api/videos/${encodeURIComponent(intent.versionOf)}/versions`, {
			...init,
			body: { title: intent.title, resolutionTier: intent.resolutionTier, variant },
		});
	}
	return api<{ video: Video }>("/api/videos", {
		...init,
		body: {
			folderId: intent.folderId,
			kind: intent.kind,
			title: intent.title,
			resolutionTier: intent.resolutionTier,
			variant,
		},
	});
}

/**
 * Creates the video record (a new video, a new version of a stack or a new
 * variant of a version) and uploads `file` as its source (browser uploads
 * never send a proxy). Picking the same file again for the same folder, kind
 * and stack resumes an interrupted upload instead of creating a duplicate.
 */
export async function createVideoAndUpload(args: CreateVideoAndUploadArgs): Promise<CreatedUpload> {
	const cut = args.kind === "cut";
	const intent: UploadIntent = {
		folderId: args.folderId,
		kind: args.kind,
		title: args.title,
		resolutionTier: args.resolutionTier,
		versionOf: cut ? (args.versionOf ?? null) : null,
		variantOf: cut ? (args.variantOf ?? null) : null,
		variant: cut ? (args.variant ?? null) : null,
	};
	const found = await findResumableVideo(args.file, intent);
	const video = found ?? (await createVideo(intent, args.signal)).video;

	const controller = new AbortController();
	if (args.signal?.aborted) controller.abort();
	else args.signal?.addEventListener("abort", () => controller.abort(), { once: true });

	const done = startBrowserUpload({
		videoId: video.id,
		role: "source",
		file: args.file,
		onProgress: args.onProgress,
		signal: controller.signal,
		intent,
	});
	// Callers await `done`; this only keeps an ignored rejection from being reported as unhandled.
	done.catch(() => {});

	return {
		videoId: video.id,
		video,
		resumed: found !== null,
		done,
		cancel: async () => {
			controller.abort();
			await done.catch(() => {});
			await abortBrowserUpload(video.id, "source");
			try {
				await api<unknown>(`/api/videos/${encodeURIComponent(video.id)}`, { method: "DELETE" });
			} catch {}
		},
	};
}
