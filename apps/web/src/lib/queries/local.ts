import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { ApiRequestError, queryString } from "#/lib/api.ts";
import { OPTIMISTIC_COMMENT_PREFIX } from "#/lib/queries/comments.ts";
import type { ApiError, Comment, ListResponse, UserSummary, Video } from "#shared/contract.ts";

/* Kinema Desktop's local Kinema, through `window.kinemaDesktop` (the v1
   contract in apps/desktop/BRIDGE.md). The types below are copied from
   apps/desktop/src/shared/bridge.ts, as BRIDGE.md asks: the web client never
   imports desktop code. In a normal browser there is no bridge, every hook
   here stays idle and the Local section renders nothing.

   Local ids are not cloud ids: every query key starts with "local" so a
   local video never lands in a cloud cache entry. */

/* ---- The bridge contract (copied from apps/desktop/src/shared/bridge.ts) ---- */

export type FileRef = { workspaceId: string; path: string };

export type LocalWorkspace = {
	id: string;
	root: string;
	name: string;
	folderId: string | null;
	folders: { path: string; kind: "raw" | "cut"; folderId: string | null }[];
	videoCount: number;
	missingCount: number;
	pendingCount: number;
	configPath: string;
	configError: string | null;
	watching: boolean;
};

export type PresenterEvent = {
	type: "present";
	videoId: string;
	t: number | null;
	range: { start: number; end: number } | null;
	compareWith: string | null;
	showCommentId: string | null;
	workspaceId: string | null;
	requestedAt: number;
};

export type PublishOptions = { folderId: string; versionOf?: string; variant?: string };
export type PublishResult = { cloudVideoId: string; server: string; upload: unknown };

/* Card offload (copied from apps/desktop/src/shared/bridge.ts, "Card offload"):
   a camera card copied to a drive, every copy verified by SHA-256, then
   uploaded from the verified copy. Optional on the bridge: desktop builds
   that predate it don't have the member. */

/** A folder in the cloud Kinema, as the web client picked it. */
export type OffloadFolder = { id: string; name: string };

/** A place the prompt offers to copy to: a mounted drive, or the last folder used. */
export type OffloadDestination = {
	path: string;
	label: string;
	/** Free space there, in bytes; null when it can't be read. */
	freeBytes: number | null;
	kind: "last" | "volume";
};

/** A card that was just mounted and is waiting for the user's answer (nothing copies until start). */
export type DetectedCard = {
	id: string;
	volumeName: string;
	mountPath: string;
	/** The camera layout that recognised it, e.g. { id: "sony-xavc", name: "Sony XAVC" }. */
	layout: { id: string; name: string };
	clipCount: number;
	clipBytes: number;
	/** Every file that will be copied (clips, sidecars, the camera's index files). */
	fileCount: number;
	totalBytes: number;
	detectedAt: number;
	/** The volume name plus the date, e.g. "A042_2026-12-10". */
	defaultName: string;
	/** An unfinished offload of this card; starting with the same destination and name resumes it. */
	resumable: { jobId: string; destination: string; cardName: string } | null;
};

export type OffloadPhase = "copying" | "verifying" | "verified" | "paused" | "failed";

export type OffloadProblemCode =
	| "card_removed"
	| "destination_missing"
	| "destination_full"
	| "permission_denied"
	| "mismatch"
	| "io_error"
	| "cancelled";

export type OffloadProblem = { code: OffloadProblemCode; message: string; path: string | null };

export type OffloadProgress = {
	bytesDone: number;
	bytesTotal: number;
	filesDone: number;
	filesTotal: number;
	/** Path relative to the card root. */
	currentFile: string | null;
	bytesPerSecond: number | null;
	etaSeconds: number | null;
};

export type OffloadUploadStatus =
	| "queued"
	| "checking"
	| "uploading"
	| "done"
	| "skipped"
	| "failed"
	| "blocked";

export type OffloadUpload = {
	/** Path relative to the card root, e.g. "PRIVATE/M4ROOT/CLIP/C0001.MP4". */
	path: string;
	status: OffloadUploadStatus;
	/** The cloud video, once created (or the existing one when skipped as a duplicate). */
	videoId: string | null;
	/** 0..1 for the current stage while uploading. */
	fraction: number | null;
	stage: "proxy" | "source" | null;
	message: string | null;
};

export type OffloadJob = {
	id: string;
	cardName: string;
	volumeName: string;
	mountPath: string;
	layoutName: string;
	/** `<destination>/<card name>`: where the copy is. */
	copyRoot: string;
	folder: OffloadFolder;
	phase: OffloadPhase;
	/** Every file copied and verified. Only then may the card be ejected. */
	safeToEject: boolean;
	cardPresent: boolean;
	ejected: boolean;
	copy: OffloadProgress;
	verify: OffloadProgress;
	mismatches: { path: string; expected: string; actual: string }[];
	problem: OffloadProblem | null;
	uploads: {
		total: number;
		done: number;
		skipped: number;
		failed: number;
		/** False until the copy is verified: nothing uploads from an unverified copy. */
		started: boolean;
		items: OffloadUpload[];
	};
	startedAt: number;
	finishedAt: number | null;
};

export type OffloadState = {
	/** Cards waiting for an answer. */
	cards: DetectedCard[];
	jobs: OffloadJob[];
	/** The last choices, offered first next time. */
	prefs: { destination: string | null; folder: OffloadFolder | null };
	destinations: OffloadDestination[];
};

export type OffloadStartOptions = {
	cardId: string;
	/** An absolute folder; the copy goes to `<destination>/<cardName>/`. */
	destination: string;
	cardName: string;
	folder: OffloadFolder;
};

/**
 * `window.kinemaDesktop.cardOffload`: present only in builds that have card
 * offload (the bridge stays version 1; check for the member).
 */
export type CardOffloadBridge = {
	state(): Promise<OffloadState>;
	/** Called on every change (throttled while copying). Returns an unsubscribe function. */
	onState(callback: (state: OffloadState) => void): () => void;
	/** The native folder picker; null when cancelled. */
	chooseDestination(): Promise<string | null>;
	start(options: OffloadStartOptions): Promise<OffloadJob>;
	/** "Not now": forgets the prompt until the card is mounted again. */
	dismiss(cardId: string): Promise<void>;
	/** Stops copying or verifying; the manifest keeps what is done, so resume continues. */
	cancel(jobId: string): Promise<void>;
	resume(jobId: string): Promise<void>;
	retryUploads(jobId: string): Promise<void>;
	/** `diskutil eject` on the card. Refused unless the job is safe to eject. */
	eject(jobId: string): Promise<void>;
	/** Removes a finished or failed job from the list (the copy and its manifest stay on disk). */
	forget(jobId: string): Promise<void>;
};

type LocalApiResponse = {
	ok: boolean;
	status: number;
	statusText: string;
	headers: Record<string, string>;
	text(): Promise<string>;
	json(): Promise<unknown>;
};

export type KinemaDesktopBridge = {
	version: 1;
	openWorkspace(): Promise<LocalWorkspace | null>;
	listWorkspaces(): Promise<LocalWorkspace[]>;
	closeWorkspace(id: string): Promise<void>;
	localApi(
		path: string,
		init?: { method?: string; headers?: Record<string, string>; body?: string },
	): Promise<LocalApiResponse>;
	mediaUrl(fileRef: FileRef): Promise<string>;
	revealInFinder(target: FileRef | string): Promise<void>;
	onPresenter(callback: (event: PresenterEvent) => void): () => void;
	onWorkspacesChanged(callback: (workspaces: LocalWorkspace[]) => void): () => void;
	publish(localVideoId: string, options: PublishOptions): Promise<PublishResult>;
	/** Card offload; absent in desktop builds that predate it. */
	cardOffload?: CardOffloadBridge;
};

/** The file record behind a local video (GET /local/videos/:id). */
export type LocalFile = {
	videoId: string;
	workspaceId: string;
	relPath: string;
	absPath: string;
	kind: "raw" | "cut";
	stack: string | null;
	version: number | null;
	variant: string | null;
	sizeBytes: number;
	mtimeMs: number;
	missing: boolean;
};

export type LocalPlayback = { mode: "direct" | "hls"; url: string; mimeType: string };

/* ---- Access ------------------------------------------------------------ */

/** The bridge, or null outside Kinema Desktop (or on a version this client doesn't speak). */
export function desktopBridge(): KinemaDesktopBridge | null {
	if (typeof window === "undefined") return null;
	const bridge = (window as { kinemaDesktop?: { version?: unknown } }).kinemaDesktop;
	return bridge?.version === 1 ? (bridge as KinemaDesktopBridge) : null;
}

/** The local Kinema API as JSON; non-2xx answers throw ApiRequestError, as `api` does. */
export async function localApi<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
	const bridge = desktopBridge();
	if (!bridge)
		throw new ApiRequestError(503, "desktop_unavailable", "Kinema Desktop isn’t running this page.");
	const response = await bridge.localApi(path, {
		method: init?.method ?? (init?.body === undefined ? "GET" : "POST"),
		headers: init?.body === undefined ? undefined : { "content-type": "application/json" },
		body: init?.body === undefined ? undefined : JSON.stringify(init.body),
	});
	if (!response.ok) {
		let error = new ApiRequestError(response.status, "http_error", `Request failed (${response.status})`);
		try {
			const data = (await response.json()) as ApiError;
			error = new ApiRequestError(
				response.status,
				data.error.code,
				data.error.message,
				data.error.hint ?? null,
				data.error.details ?? null,
				data.error.requestId ?? null,
			);
		} catch {}
		throw error;
	}
	return (await response.json()) as T;
}

/** Every page of a local list. */
async function localAll<T>(path: string) {
	const items: T[] = [];
	let cursor: string | null = null;
	const separator = path.includes("?") ? "&" : "?";
	for (let page = 0; page < 20; page += 1) {
		const response: ListResponse<T> = await localApi<ListResponse<T>>(
			`${path}${separator}${queryString({ limit: 200, cursor }).slice(1)}`,
		);
		items.push(...response.data);
		cursor = response.nextCursor;
		if (!cursor) break;
	}
	return items;
}

const WORKSPACES_KEY = ["local", "workspaces"] as const;

/** The open workspaces, kept current by onWorkspacesChanged. Idle without the bridge. */
export function useLocalWorkspaces() {
	const bridge = desktopBridge();
	const queryClient = useQueryClient();
	useEffect(() => {
		if (!bridge) return;
		return bridge.onWorkspacesChanged((workspaces) => {
			queryClient.setQueryData(WORKSPACES_KEY, workspaces);
			void queryClient.invalidateQueries({ queryKey: ["local", "videos"] });
		});
	}, [bridge, queryClient]);
	return useQuery({
		queryKey: WORKSPACES_KEY,
		queryFn: () => (bridge ? bridge.listWorkspaces() : Promise.resolve([])),
		enabled: bridge !== null,
	});
}

/** Shows the native folder picker and opens what is picked; null when cancelled. */
export function useOpenWorkspace() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: async () => {
			const bridge = desktopBridge();
			if (!bridge) return null;
			return bridge.openWorkspace();
		},
		onSuccess: (workspace) => {
			if (workspace) void queryClient.invalidateQueries({ queryKey: WORKSPACES_KEY });
		},
	});
}

/** Every video file indexed in a workspace (its folder and the ones under it), newest first. */
export function useLocalVideos(workspace: LocalWorkspace | undefined) {
	const folderId = workspace?.folderId ?? null;
	return useQuery({
		queryKey: ["local", "videos", folderId],
		/* Every version and variant: each is its own file here, published on its own. */
		queryFn: () =>
			localAll<Video>(`/videos${queryString({ ancestor: folderId, sort: "-created", latestOnly: false })}`),
		enabled: desktopBridge() !== null && folderId !== null,
	});
}

export type LocalVideoPage = { video: Video; file: LocalFile | null; playback: LocalPlayback | null };

/** One local video, its file and its window playback URL. */
export function useLocalVideo(videoId: string) {
	return useQuery({
		queryKey: ["local", "video", videoId],
		queryFn: async (): Promise<LocalVideoPage> => {
			const id = encodeURIComponent(videoId);
			const [{ video }, local] = await Promise.all([
				localApi<{ video: Video }>(`/videos/${id}`),
				localApi<{ video: { local: LocalFile | null; playback: LocalPlayback | null } }>(
					`/local/videos/${id}`,
				),
			]);
			return { video, file: local.video.local, playback: local.video.playback };
		},
		enabled: desktopBridge() !== null,
		/* An HLS review copy grows while it transcodes; the URL stays put. */
		staleTime: 60_000,
	});
}

const commentsKey = (videoId: string) => ["local", "comments", videoId] as const;

export function useLocalComments(videoId: string) {
	return useQuery({
		queryKey: commentsKey(videoId),
		queryFn: () => localAll<Comment>(`/comments${queryString({ video: videoId, sort: "time" })}`),
		enabled: desktopBridge() !== null,
	});
}

/* The row shows at once (pending) and rolls back on failure, as cloud comments do. */
export function useCreateLocalComment(videoId: string, author: UserSummary | undefined) {
	const queryClient = useQueryClient();
	const key = commentsKey(videoId);
	return useMutation({
		mutationFn: (body: { text: string; timestampSeconds: number; parentId?: string | null }) =>
			localApi<{ comment: Comment }>("/comments", { method: "POST", body: { videoId, ...body } }),
		onMutate: async (body) => {
			await queryClient.cancelQueries({ queryKey: key });
			const previous = queryClient.getQueryData<Comment[]>(key);
			const now = Date.now();
			const optimistic: Comment = {
				id: `${OPTIMISTIC_COMMENT_PREFIX}${crypto.randomUUID()}`,
				videoId,
				stackId: videoId,
				folderId: "",
				parentId: body.parentId ?? null,
				author: { ...(author ?? { id: "", name: "You", email: "", avatarUrl: null }), via: null },
				text: body.text,
				timestampSeconds: body.timestampSeconds,
				timecode: "",
				range: null,
				annotation: null,
				resolved: false,
				createdAt: now,
				updatedAt: now,
				editedAt: null,
				etag: String(now),
				mentions: [],
				attachments: [],
			};
			queryClient.setQueryData<Comment[]>(key, (comments) => [...(comments ?? []), optimistic]);
			return { previous };
		},
		onError: (_error, _body, context) => {
			if (context?.previous) queryClient.setQueryData(key, context.previous);
		},
		onSettled: () => void queryClient.invalidateQueries({ queryKey: key }),
	});
}

/** Text or resolved; the list changes at once and rolls back on failure. */
export function useUpdateLocalComment(videoId: string) {
	const queryClient = useQueryClient();
	const key = commentsKey(videoId);
	return useMutation({
		mutationFn: ({ commentId, ...patch }: { commentId: string; text?: string; resolved?: boolean }) =>
			localApi<{ comment: Comment }>(`/comments/${encodeURIComponent(commentId)}`, {
				method: "PATCH",
				body: patch,
			}),
		onMutate: async ({ commentId, ...patch }) => {
			await queryClient.cancelQueries({ queryKey: key });
			const previous = queryClient.getQueryData<Comment[]>(key);
			queryClient.setQueryData<Comment[]>(key, (comments) =>
				comments?.map((comment) => (comment.id === commentId ? { ...comment, ...patch } : comment)),
			);
			return { previous };
		},
		onError: (_error, _input, context) => {
			if (context?.previous) queryClient.setQueryData(key, context.previous);
		},
		onSettled: () => void queryClient.invalidateQueries({ queryKey: key }),
	});
}

/** A comment and its replies (the server deletes them together). */
export function useDeleteLocalComment(videoId: string) {
	const queryClient = useQueryClient();
	const key = commentsKey(videoId);
	return useMutation({
		mutationFn: (commentId: string) =>
			localApi<unknown>(`/comments/${encodeURIComponent(commentId)}`, { method: "DELETE" }),
		onMutate: async (commentId) => {
			await queryClient.cancelQueries({ queryKey: key });
			const previous = queryClient.getQueryData<Comment[]>(key);
			queryClient.setQueryData<Comment[]>(key, (comments) =>
				comments?.filter((comment) => comment.id !== commentId && comment.parentId !== commentId),
			);
			return { previous };
		},
		onError: (_error, _id, context) => {
			if (context?.previous) queryClient.setQueryData(key, context.previous);
		},
		onSettled: () => void queryClient.invalidateQueries({ queryKey: key }),
	});
}

/* Where a publish stands, per local video, for this window's life: the
   bridge keeps no record of past uploads, so a reload forgets them (the
   cloud copy is in its folder either way). */
export type LocalPublishState =
	| { kind: "local" }
	| { kind: "uploading"; progress: null }
	| { kind: "synced"; cloudVideoId: string }
	| { kind: "failed"; message: string };

const publishKey = (videoId: string) => ["local", "publish", videoId] as const;
const LOCAL_ONLY: LocalPublishState = { kind: "local" };

export function useLocalPublishState(videoId: string): LocalPublishState {
	const { data } = useQuery({
		queryKey: publishKey(videoId),
		queryFn: () => LOCAL_ONLY,
		initialData: LOCAL_ONLY,
		staleTime: Number.POSITIVE_INFINITY,
		gcTime: Number.POSITIVE_INFINITY,
	});
	return data;
}

/** Uploads a local render to the cloud with the user's CLI (bridge.publish). */
export function usePublishLocal() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({ videoId, options }: { videoId: string; options: PublishOptions }) => {
			const bridge = desktopBridge();
			if (!bridge) throw new Error("Kinema Desktop isn’t running this page.");
			return bridge.publish(videoId, options);
		},
		onMutate: ({ videoId }) =>
			queryClient.setQueryData<LocalPublishState>(publishKey(videoId), { kind: "uploading", progress: null }),
		onSuccess: (result, { videoId }) =>
			queryClient.setQueryData<LocalPublishState>(publishKey(videoId), {
				kind: "synced",
				cloudVideoId: result.cloudVideoId,
			}),
		onError: (error, { videoId }) =>
			queryClient.setQueryData<LocalPublishState>(publishKey(videoId), {
				kind: "failed",
				message: publishErrorMessage(error),
			}),
	});
}

/* The bridge rejects with "cli_missing: …", "not_signed_in: …"; say what to do. */
export function publishErrorMessage(error: unknown) {
	const text = error instanceof Error ? error.message : String(error);
	if (text.includes("cli_missing")) return "Install the kinema CLI to publish from this Mac.";
	if (text.includes("not_signed_in")) return "Sign in with `kinema login` first, then publish again.";
	return text.replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
}

/** A still from a local video, through the local API (its Mux URL is rewritten to kinema-local://). */
export function useLocalFrame(videoId: string, t: number, enabled: boolean) {
	return useQuery({
		queryKey: ["local", "frame", videoId, t],
		queryFn: async () => {
			const { frames } = await localApi<{ frames: { url: string }[] }>(
				`/videos/${encodeURIComponent(videoId)}/frames${queryString({ t, width: 320 })}`,
			);
			return frames[0]?.url ?? null;
		},
		enabled: enabled && desktopBridge() !== null,
		staleTime: 60 * 60_000,
		retry: false,
	});
}

/**
 * Calls `onPresent` whenever an agent asks the window to show something
 * (POST /api/local/present). Subscribing also delivers the last event that
 * arrived while nothing listened.
 */
export function usePresenter(onPresent: (event: PresenterEvent) => void) {
	const latest = useRef(onPresent);
	latest.current = onPresent;
	useEffect(() => {
		const bridge = desktopBridge();
		if (!bridge) return;
		return bridge.onPresenter((event) => latest.current(event));
	}, []);
}
