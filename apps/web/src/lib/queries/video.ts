import {
	type QueryClient,
	queryOptions,
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { api, fetchAll, queryString } from "#/lib/api.ts";
import {
	type DeleteResult,
	type DownloadResponse,
	type FileRole,
	type FolderRef,
	type ListResponse,
	QUERY_KEYS,
	type ResolutionTier,
	type VersionGroup,
	type Video,
	type VideoExpanded,
	type WorkflowStatus,
} from "#shared/contract.ts";

/* One video and everything its page shows: its folder and path, every
   version in the stack (variants nested) and the linked footage, from one
   GET /videos/:id?expand=folder,versions,links. The VideoRoom signal
   (lib/realtime/use-video-room.ts) refetches it; the poll below is only a
   backstop while the video is still uploading or encoding. */

export type VideoPageData = {
	video: Video;
	folder: FolderRef;
	/** The stack, oldest version first, variants nested (one unlabelled variant for most versions). */
	versions: VersionGroup[];
	/** Raw clips this cut uses, or cuts using this raw clip. */
	links: Video[];
};

const videoPath = (videoId: string) => `/api/videos/${encodeURIComponent(videoId)}`;

const UNSETTLED_POLL_MS = 10_000;

/** The video fields alone, without expansions. */
function plainVideo(video: VideoExpanded): Video {
	const {
		folder: _folder,
		versions: _versions,
		variants: _variants,
		links: _links,
		comments: _comments,
		...rest
	} = video;
	return rest;
}

export function videoQueryOptions(videoId: string) {
	return queryOptions({
		queryKey: QUERY_KEYS.video(videoId),
		queryFn: async ({ signal }): Promise<VideoPageData> => {
			const { video } = await api<{ video: VideoExpanded }>(
				`${videoPath(videoId)}?expand=folder,versions,links`,
				{ signal },
			);
			const [versions, links] = await Promise.all([
				video.versions?.truncated
					? fetchAll<VersionGroup>(`${videoPath(videoId)}/versions`, { signal })
					: (video.versions?.data ?? []),
				video.links?.truncated
					? fetchAll<Video>(`${videoPath(videoId)}/links`, { signal })
					: (video.links?.data ?? []),
			]);
			return {
				video: plainVideo(video),
				folder: video.folder ?? { id: video.folderId, name: "", path: [] },
				versions,
				links,
			};
		},
		refetchInterval: (query) => {
			const video = query.state.data?.video;
			const unsettled =
				video?.status === "uploading" ||
				video?.status === "processing" ||
				video?.pendingResolutionTier != null;
			return unsettled ? UNSETTLED_POLL_MS : false;
		},
	});
}

export function useVideo(videoId: string) {
	return useQuery(videoQueryOptions(videoId));
}

/** Every video of a stack, flat, oldest version first. */
export function stackVideos(versions: readonly VersionGroup[]) {
	return versions.flatMap((group) => group.variants);
}

/** `v3 · Steel blue`, or `v3` for an unlabelled version. */
export function versionLabel(video: Pick<Video, "versionNumber" | "variant">) {
	return video.variant ? `v${video.versionNumber} · ${video.variant}` : `v${video.versionNumber}`;
}

/* Writes a changed video into its own page data and every cached page
   that lists it (its stack's other versions and variants, linked footage). */
function patchCachedVideo(queryClient: QueryClient, next: Video) {
	queryClient.setQueriesData<VideoPageData>({ queryKey: ["video"] }, (data) => {
		if (!data) return data;
		const swap = (video: Video) => (video.id === next.id ? next : video);
		const inStack = data.video.stackId === next.stackId;
		return {
			...data,
			video: swap(data.video),
			versions: inStack
				? data.versions.map((group) => ({ ...group, variants: group.variants.map(swap) }))
				: data.versions,
			links: data.links.map(swap),
		};
	});
}

/* A pick moves the star (and maybe the head) within the version: show it at
   once in every cached page of that stack. */
function applyPick(queryClient: QueryClient, picked: Video, value: boolean) {
	queryClient.setQueriesData<VideoPageData>({ queryKey: ["video"] }, (data) => {
		if (!data || data.video.stackId !== picked.stackId) return data;
		const mark = (video: Video): Video =>
			video.versionNumber !== picked.versionNumber
				? video
				: { ...video, picked: video.id === picked.id ? value : value ? false : video.picked };
		return {
			...data,
			video: mark(data.video),
			versions: data.versions.map((group) =>
				group.versionNumber !== picked.versionNumber
					? group
					: {
							...group,
							pickedId: value ? picked.id : group.pickedId === picked.id ? null : group.pickedId,
							variants: group.variants.map(mark),
						},
			),
		};
	});
}

function invalidateStack(queryClient: QueryClient, stackId: string, folderId: string) {
	void queryClient.invalidateQueries({
		queryKey: ["video"],
		predicate: (query) => (query.state.data as VideoPageData | undefined)?.video.stackId === stackId,
	});
	void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.folder(folderId) });
	void queryClient.invalidateQueries({ queryKey: ["videos"] });
}

export type VideoPatch = {
	metadata?: Record<string, string>;
	title?: string;
	workflowStatus?: WorkflowStatus;
	/** Rename the variant; null makes it unlabelled. */
	variant?: string | null;
	/** true picks this variant for its version (unpicking its siblings). */
	picked?: boolean;
};

/**
 * Rename, move through review, rename a variant or pick one. Applied at
 * once and rolled back on failure. The write carries the video's etag
 * (If-Match); a 412 means someone changed it first, and main.tsx refetches.
 */
export function useUpdateVideo() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({ video, patch }: { video: Video; patch: VideoPatch }) =>
			api<{ video: Video }>(videoPath(video.id), { method: "PATCH", body: patch, ifMatch: video.etag }),
		// Synchronous: awaiting the cancel would land the optimistic patch after
		// the editor closed. cancelQueries reverts an in-flight fetch at once.
		onMutate: ({ video, patch }) => {
			void queryClient.cancelQueries({ queryKey: ["video"] });
			const previous = queryClient.getQueriesData<VideoPageData>({ queryKey: ["video"] });
			const { picked, ...fields } = patch;
			patchCachedVideo(queryClient, { ...video, ...fields });
			if (picked !== undefined) applyPick(queryClient, video, picked);
			return { previous };
		},
		onError: (_error, _input, context) => {
			for (const [key, data] of context?.previous ?? []) queryClient.setQueryData(key, data);
		},
		onSuccess: ({ video }, { patch }) => {
			patchCachedVideo(queryClient, video);
			if (patch.metadata) void queryClient.invalidateQueries({ queryKey: ["collections"] });
			if (patch.picked !== undefined || patch.variant !== undefined) {
				invalidateStack(queryClient, video.stackId, video.folderId);
			} else {
				void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.folder(video.folderId) });
			}
		},
	});
}

/** What deleting this video would remove, changing nothing. */
export function deleteVideoDryRun(videoId: string) {
	return api<DeleteResult>(`${videoPath(videoId)}?dryRun=true`, { method: "DELETE" });
}

export function useDeleteVideo() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (video: Video) => api<DeleteResult>(videoPath(video.id), { method: "DELETE" }),
		// The page navigates away on success; its queries are garbage-collected
		// once unobserved, so they aren't removed here (that would refetch a 404).
		onSuccess: (_result, video) => {
			void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.folder(video.folderId) });
			void queryClient.invalidateQueries({ queryKey: ["videos"] });
			// Other versions renumber, or another variant becomes the head.
			if (video.kind === "cut") {
				void queryClient.invalidateQueries({
					queryKey: ["video"],
					predicate: (query) => query.queryKey[1] !== video.id,
				});
			}
		},
	});
}

/** Re-encodes from the original on R2, e.g. a 1080p video upgraded to 4K. */
export function useReprocessVideo(videoId: string) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (resolutionTier: ResolutionTier) =>
			api<{ video: Video }>(`${videoPath(videoId)}/reprocess`, { body: { resolutionTier } }),
		onSuccess: ({ video }) => {
			patchCachedVideo(queryClient, video);
			void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.video(videoId) });
			void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.folder(video.folderId) });
		},
	});
}

/** Replaces the raw clips linked to a cut. */
export function useSetLinkedVideos(videoId: string) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (videoIds: string[]) =>
			api<ListResponse<Video>>(`${videoPath(videoId)}/links`, { method: "PUT", body: { videoIds } }),
		onSuccess: (response, videoIds) => {
			queryClient.setQueryData<VideoPageData>(QUERY_KEYS.video(videoId), (data) =>
				data ? { ...data, links: response.data } : data,
			);
			// The clips' own "Used in" lists changed too.
			for (const id of videoIds) void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.video(id) });
		},
		onSettled: () => void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.video(videoId) }),
	});
}

/** A short-lived signed R2 URL for one of the video's files. */
export function fetchDownload(videoId: string, role: FileRole) {
	return api<DownloadResponse>(`${videoPath(videoId)}/files/${role}/download`);
}

const RAW_CLIPS_PAGE = 30;

/* Raw clips anywhere in the team, newest first, for the cut's link picker.
   `q` filters by title server-side; an empty `q` lists the newest. Paged:
   the picker loads more as its list scrolls. */
export function useRawClips(q: string, options: { enabled: boolean }) {
	return useInfiniteQuery({
		queryKey: QUERY_KEYS.videos(`raw:${q}`),
		initialPageParam: null as string | null,
		queryFn: ({ pageParam, signal }) =>
			api<ListResponse<VideoExpanded>>(
				`/api/videos${queryString({ kind: "raw", q, sort: "-created", expand: "folder", limit: RAW_CLIPS_PAGE, cursor: pageParam })}`,
				{ signal },
			),
		getNextPageParam: (page) => page.nextCursor,
		enabled: options.enabled,
	});
}
