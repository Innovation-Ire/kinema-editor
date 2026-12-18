// Video writes from folder pages: bulk edits, moves, deletes and downloads,
// and the variant counts behind the cards' "3 looks" badge. Writes patch the
// folder's cached FolderPage first, so a bulk action shows at once. Playback
// sessions come from playback.ts.
import { type QueryClient, queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, fetchAll } from "#/lib/api.ts";
import type { FolderPage } from "#/lib/queries/folders.ts";
import {
	type DeleteResult,
	type DownloadResponse,
	type ListResponse,
	type PlaybackSession,
	QUERY_KEYS,
	type Video,
	type VideoExpanded,
	type WorkflowStatus,
} from "#shared/contract.ts";

/** The newest uploads anywhere in the team (stack heads), with their folder. */
export function recentVideosQueryOptions(limit: number) {
	return queryOptions({
		queryKey: QUERY_KEYS.videos(`recent:${limit}`),
		queryFn: ({ signal }) =>
			api<ListResponse<VideoExpanded>>(`/api/videos?sort=-created&expand=folder&limit=${limit}`, { signal }),
	});
}

/** Deletes run this many requests at once; there is no bulk delete endpoint. */
const DELETE_CONCURRENCY = 4;
/** POST /videos/bulk-update takes at most this many ids. */
const BULK_UPDATE_MAX = 100;

export function muxThumbnailUrl(session: PlaybackSession) {
	if (session.provider === "local") return session.thumbnailUrl;
	return `https://image.mux.com/${session.playbackId}/thumbnail.webp?token=${encodeURIComponent(session.thumbnailToken)}`;
}

/** The player timeline's storyboard VTT (WebP tiles), as Mux Player built it. */
export function muxStoryboardUrl(session: PlaybackSession) {
	if (session.provider === "local") return session.thumbnailUrl;
	return `https://image.mux.com/${session.playbackId}/storyboard.vtt?token=${encodeURIComponent(session.storyboardToken)}&format=webp`;
}

/**
 * Asks the Worker for a presigned URL for the original (or, while only the
 * review copy is uploaded, that), then hands it to the browser's downloader.
 */
export async function downloadVideo(video: Video) {
	const role = video.source.status === "ready" || video.proxy.status !== "ready" ? "source" : "proxy";
	const { url, filename } = await api<DownloadResponse>(
		`/api/videos/${encodeURIComponent(video.id)}/files/${role}/download`,
	);
	const link = document.createElement("a");
	link.href = url;
	link.download = filename;
	link.rel = "noopener";
	document.body.append(link);
	link.click();
	link.remove();
}

type VideoPatch = { title?: string; workflowStatus?: WorkflowStatus; folderId?: string };

function patchFolderVideos(queryClient: QueryClient, folderId: string, change: (videos: Video[]) => Video[]) {
	const key = QUERY_KEYS.folder(folderId);
	const previous = queryClient.getQueryData<FolderPage>(key);
	if (previous) queryClient.setQueryData<FolderPage>(key, { ...previous, videos: change(previous.videos) });
	return previous;
}

export type BulkResult = { done: number; failed: number; error: unknown };

async function runBulk(
	ids: readonly string[],
	action: (id: string) => Promise<unknown>,
): Promise<BulkResult> {
	let next = 0;
	let done = 0;
	let failed = 0;
	let error: unknown = null;
	const worker = async () => {
		while (next < ids.length) {
			const id = ids[next];
			next += 1;
			if (id === undefined) return;
			try {
				await action(id);
				done += 1;
			} catch (caught) {
				failed += 1;
				error ??= caught;
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(DELETE_CONCURRENCY, ids.length) }, worker));
	return { done, failed, error };
}

/**
 * Updates videos in one folder through POST /videos/bulk-update, all or
 * nothing per hundred. A move or status change applies to the cache first and
 * rolls back on failure; the folder refetches afterwards either way.
 */
export function useUpdateVideos(folderId: string) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: async ({ videoIds, patch }: { videoIds: readonly string[]; patch: VideoPatch }) => {
			const updated: Video[] = [];
			for (let index = 0; index < videoIds.length; index += BULK_UPDATE_MAX) {
				const ids = videoIds.slice(index, index + BULK_UPDATE_MAX);
				const response = await api<ListResponse<Video>>("/api/videos/bulk-update", {
					body: { ids, patch },
					idempotencyKey: crypto.randomUUID(),
				});
				updated.push(...response.data);
			}
			return updated;
		},
		onMutate: async ({ videoIds, patch }) => {
			await queryClient.cancelQueries({ queryKey: QUERY_KEYS.folder(folderId) });
			const ids = new Set(videoIds);
			const previous = patchFolderVideos(queryClient, folderId, (videos) =>
				patch.folderId && patch.folderId !== folderId
					? videos.filter((video) => !ids.has(video.id))
					: videos.map((video) => (ids.has(video.id) ? { ...video, ...patch } : video)),
			);
			return { previous };
		},
		onError: (_error, _input, context) => {
			if (context?.previous) queryClient.setQueryData(QUERY_KEYS.folder(folderId), context.previous);
		},
		onSettled: (_result, _error, { videoIds, patch }) => {
			void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.folder(folderId) });
			if (patch.folderId) void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.folder(patch.folderId) });
			void queryClient.invalidateQueries({ queryKey: ["videos"] });
			for (const id of videoIds) void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.video(id) });
		},
	});
}

/** Deletes videos (their R2 files and Mux assets go with them). */
export function useDeleteVideos(folderId: string) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (videoIds: readonly string[]) =>
			runBulk(videoIds, (id) =>
				api<DeleteResult>(`/api/videos/${encodeURIComponent(id)}`, { method: "DELETE" }),
			),
		onMutate: async (videoIds) => {
			await queryClient.cancelQueries({ queryKey: QUERY_KEYS.folder(folderId) });
			const ids = new Set(videoIds);
			const previous = patchFolderVideos(queryClient, folderId, (videos) =>
				videos.filter((video) => !ids.has(video.id)),
			);
			return { previous };
		},
		onError: (_error, _ids, context) => {
			if (context?.previous) queryClient.setQueryData(QUERY_KEYS.folder(folderId), context.previous);
		},
		onSettled: (_result, _error, videoIds) => {
			void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.folder(folderId) });
			void queryClient.invalidateQueries({ queryKey: ["videos"] });
			for (const id of videoIds) queryClient.removeQueries({ queryKey: QUERY_KEYS.video(id) });
		},
	});
}

/** `${stackId}:${versionNumber}` */
const versionKey = (video: Pick<Video, "stackId" | "versionNumber">) =>
	`${video.stackId}:${video.versionNumber}`;

/**
 * How many variants (looks) each cut head's version has, by head id (only
 * counts above one). Video carries no count, so this lists the folder's cuts
 * with every version and variant (latestOnly=false) and counts siblings: one
 * extra request per folder page that has cuts.
 */
export function useVariantCounts(folderId: string, heads: readonly Video[]) {
	/* An unnamed pick can still have siblings, so any cut head may have looks. */
	const cuts = heads.filter((video) => video.kind === "cut");
	const enabled = cuts.length > 0;
	const counts = useQuery({
		queryKey: QUERY_KEYS.videos(`variant-counts:${folderId}`),
		queryFn: async ({ signal }) => {
			const all = await fetchAll<Video>(
				`/api/videos?folder=${encodeURIComponent(folderId)}&kind=cut&latestOnly=false&sort=created`,
				{ signal },
			);
			const byVersion = new Map<string, number>();
			for (const video of all) byVersion.set(versionKey(video), (byVersion.get(versionKey(video)) ?? 0) + 1);
			return byVersion;
		},
		enabled,
	});
	const result = new Map<string, number>();
	if (!counts.data) return result;
	for (const head of cuts) {
		const count = counts.data.get(versionKey(head)) ?? 0;
		if (count > 1) result.set(head.id, count);
	}
	return result;
}

export function playbackSessionIdentity(session: PlaybackSession) {
	return session.provider === "local"
		? `${session.src}:${session.expiresAt}:${session.maxResolution}`
		: session.playbackToken;
}
export function localThumbnailUrl(base: string, seconds: number, width = 320) {
	const url = new URL(base, "https://local.invalid");
	if (url.origin !== "https://local.invalid" || !url.pathname.startsWith("/api/"))
		throw new Error("Local media must use authenticated host URLs");
	url.searchParams.set("time", String(Math.max(0, Math.min(21600, Math.floor(seconds * 4) / 4))));
	url.searchParams.set("width", String(Math.max(64, Math.min(1920, Math.round(width)))));
	return `${url.pathname}${url.search}`;
}
