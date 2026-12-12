// The app-wide upload queue. It lives at module scope, not in a component, so
// uploads keep running while you move between folders; React reads it through
// useSyncExternalStore. Files upload one at a time: each already runs six
// parallel PUTs, so a second file would only split the same bandwidth.
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect, useSyncExternalStore } from "react";
import { api } from "#/lib/api.ts";
import {
	abortBrowserUpload,
	type CreatedUpload,
	createVideoAndUpload,
	isUploadCancelled,
	startBrowserUpload,
	type UploadProgress,
} from "#/lib/upload/browser-upload.ts";
import { QUERY_KEYS, type ResolutionTier, type Video, type VideoKind } from "#shared/contract.ts";

export type UploadQueueState =
	| "queued"
	| "starting"
	| "uploading"
	| "finishing"
	| "done"
	| "failed"
	| "cancelled";

export type UploadQueueItem = {
	id: string;
	folderId: string;
	teamSlug: string | null;
	/** Null until the video record exists. */
	videoId: string | null;
	kind: VideoKind;
	title: string;
	fileName: string;
	sizeBytes: number;
	state: UploadQueueState;
	progress: UploadProgress | null;
	error: string | null;
	/** Picked up an interrupted upload rather than starting over. */
	resumed: boolean;
};

export type EnqueueUploadRequest = {
	folderId: string;
	teamSlug?: string | null;
	file: File;
	kind: VideoKind;
	title: string;
	resolutionTier: ResolutionTier;
	/** A video id: upload a new version on top of its stack. */
	versionOf?: string | null;
	/** A video id: upload a new variant at its version (with `variant`). */
	variantOf?: string | null;
	/** The new version's or variant's label. */
	variant?: string | null;
};

/** Upload a file into a video that already exists (resuming one that stopped). */
export type ResumeUploadRequest = { video: Video; teamSlug?: string | null; file: File };

type Job = {
	item: UploadQueueItem;
	file: File;
	create: EnqueueUploadRequest | null;
	/** Delete the video on cancel only if this queue created it. */
	ownsVideo: boolean;
	controller: AbortController | null;
	cancelled: boolean;
};

const MAX_ACTIVE_FILES = 1;
const ACTIVE_STATES: ReadonlySet<UploadQueueState> = new Set([
	"queued",
	"starting",
	"uploading",
	"finishing",
]);

let jobs: Job[] = [];
let snapshot: readonly UploadQueueItem[] = [];
const listeners = new Set<() => void>();
let queryClient: QueryClient | null = null;
let beforeUnloadInstalled = false;

export function isUploadActive(item: UploadQueueItem) {
	return ACTIVE_STATES.has(item.state);
}

function handleBeforeUnload(event: BeforeUnloadEvent) {
	event.preventDefault();
	// Older Chromium still needs returnValue set to show the prompt.
	event.returnValue = "";
}

function syncBeforeUnload() {
	const active = jobs.some((job) => isUploadActive(job.item));
	if (active && !beforeUnloadInstalled) window.addEventListener("beforeunload", handleBeforeUnload);
	if (!active && beforeUnloadInstalled) window.removeEventListener("beforeunload", handleBeforeUnload);
	beforeUnloadInstalled = active;
}

function emit() {
	snapshot = jobs.map((job) => job.item);
	syncBeforeUnload();
	for (const listener of listeners) listener();
}

function update(job: Job, patch: Partial<UploadQueueItem>) {
	job.item = { ...job.item, ...patch };
	emit();
}

function invalidate(folderId: string, videoId: string | null) {
	void queryClient?.invalidateQueries({ queryKey: QUERY_KEYS.folder(folderId) });
	void queryClient?.invalidateQueries({ queryKey: ["videos"] });
	if (videoId) {
		/* A new version or variant changes its whole stack's switcher. */
		void queryClient?.invalidateQueries({ queryKey: ["video"] });
	}
}

function messageOf(error: unknown) {
	return error instanceof Error && error.message ? error.message : "Upload failed";
}

function onProgressFor(job: Job) {
	return (progress: UploadProgress) => {
		if (job.cancelled) return;
		update(job, {
			progress,
			state: progress.uploadedBytes >= progress.totalBytes ? "finishing" : "uploading",
			resumed: job.item.resumed || progress.resumed,
		});
	};
}

async function discard(job: Job) {
	const videoId = job.item.videoId;
	if (videoId) {
		await abortBrowserUpload(videoId, "source");
		if (job.ownsVideo) {
			try {
				await api<unknown>(`/api/videos/${encodeURIComponent(videoId)}`, { method: "DELETE" });
			} catch {}
		}
		invalidate(job.item.folderId, videoId);
	}
}

async function run(job: Job) {
	const controller = new AbortController();
	job.controller = controller;
	update(job, { state: "starting", error: null });
	try {
		let created: CreatedUpload | null = null;
		if (job.item.videoId === null && job.create) {
			created = await createVideoAndUpload({
				...job.create,
				signal: controller.signal,
				onProgress: onProgressFor(job),
			});
			update(job, { videoId: created.videoId, resumed: created.resumed });
			invalidate(job.item.folderId, null);
			await created.done;
		} else if (job.item.videoId !== null) {
			await startBrowserUpload({
				videoId: job.item.videoId,
				role: "source",
				file: job.file,
				signal: controller.signal,
				onProgress: onProgressFor(job),
			});
		}
		update(job, { state: "done", error: null });
		invalidate(job.item.folderId, job.item.videoId);
	} catch (error) {
		if (job.cancelled || isUploadCancelled(error)) {
			await discard(job);
			update(job, { state: "cancelled", error: null });
		} else {
			update(job, { state: "failed", error: messageOf(error) });
			invalidate(job.item.folderId, job.item.videoId);
		}
	} finally {
		job.controller = null;
		pump();
	}
}

function pump() {
	let running = jobs.filter((job) => job.controller !== null).length;
	for (const job of jobs) {
		if (running >= MAX_ACTIVE_FILES) return;
		if (job.item.state === "queued" && job.controller === null) {
			running += 1;
			void run(job);
		}
	}
}

function newId() {
	return typeof crypto.randomUUID === "function"
		? crypto.randomUUID()
		: `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function enqueue(request: EnqueueUploadRequest) {
	const job: Job = {
		item: {
			id: newId(),
			folderId: request.folderId,
			teamSlug: request.teamSlug ?? null,
			videoId: null,
			kind: request.kind,
			title: request.title,
			fileName: request.file.name,
			sizeBytes: request.file.size,
			state: "queued",
			progress: null,
			error: null,
			resumed: false,
		},
		file: request.file,
		create: request,
		ownsVideo: true,
		controller: null,
		cancelled: false,
	};
	jobs = [...jobs, job];
	emit();
	pump();
	return job.item.id;
}

function resumeInto(request: ResumeUploadRequest) {
	const existing = jobs.find((job) => job.item.videoId === request.video.id && isUploadActive(job.item));
	if (existing) return existing.item.id;
	const job: Job = {
		item: {
			id: newId(),
			folderId: request.video.folderId,
			teamSlug: request.teamSlug ?? null,
			videoId: request.video.id,
			kind: request.video.kind,
			title: request.video.title,
			fileName: request.file.name,
			sizeBytes: request.file.size,
			state: "queued",
			progress: null,
			error: null,
			resumed: true,
		},
		file: request.file,
		create: null,
		ownsVideo: false,
		controller: null,
		cancelled: false,
	};
	jobs = [...jobs, job];
	emit();
	pump();
	return job.item.id;
}

function cancel(id: string) {
	const job = jobs.find((entry) => entry.item.id === id);
	if (!job || job.item.state === "done" || job.item.state === "cancelled") return;
	job.cancelled = true;
	if (job.controller) {
		// run() sees the abort, discards and marks the item cancelled.
		job.controller.abort();
		return;
	}
	update(job, { state: "cancelled", error: null });
	void discard(job);
}

function retry(id: string) {
	const job = jobs.find((entry) => entry.item.id === id);
	if (!job || job.item.state !== "failed") return;
	update(job, { state: "queued", error: null });
	pump();
}

function dismiss(id: string) {
	const before = jobs.length;
	jobs = jobs.filter((job) => job.item.id !== id || isUploadActive(job.item));
	if (jobs.length !== before) emit();
}

function clearFinished() {
	const before = jobs.length;
	jobs = jobs.filter((job) => isUploadActive(job.item) || job.item.state === "failed");
	if (jobs.length !== before) emit();
}

function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

function getSnapshot() {
	return snapshot;
}

/** Lets finished uploads refresh the folder they landed in. */
export function bindUploadQueryClient(client: QueryClient) {
	queryClient = client;
}

const actions = { enqueue, resumeInto, cancel, retry, dismiss, clearFinished } as const;

export function useUploadQueue() {
	const client = useQueryClient();
	useEffect(() => bindUploadQueryClient(client), [client]);
	const items = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
	return { items, ...actions };
}

/**
 * The newest queue item for one video, or null. Items are replaced only when
 * they change, so a card re-renders for its own upload's progress, not for
 * every upload in the queue.
 */
export function useUploadForVideo(videoId: string) {
	const select = () => {
		for (let index = snapshot.length - 1; index >= 0; index -= 1) {
			const item = snapshot[index];
			if (item?.videoId === videoId) return item;
		}
		return null;
	};
	return useSyncExternalStore(subscribe, select, select);
}
