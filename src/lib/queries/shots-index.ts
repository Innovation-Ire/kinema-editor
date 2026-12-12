import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, fetchAll } from "#/lib/api.ts";
import type { MediaIndex, Shot } from "#shared/operations/media-index.ts";

/* A video's shots (Mux shot detection, with the tags and people set by
   hand) and its search index status (shared/operations/media-index.ts).
   The contact sheet reads both; the video page's Info tab shares the shots
   key. Tag edits send the shot's etag as If-Match. */

const videoPath = (videoId: string) => `/api/videos/${encodeURIComponent(videoId)}`;
export const shotsKey = (videoId: string) => ["shots", videoId] as const;
export const mediaIndexKey = (videoId: string) => ["media-index", videoId] as const;

/** Polls while a run is queued or running. */
const INDEX_POLL_MS = 4_000;

export function useShots(videoId: string, enabled = true) {
	return useQuery({
		queryKey: shotsKey(videoId),
		queryFn: ({ signal }) => fetchAll<Shot>(`${videoPath(videoId)}/shots`, { signal }),
		enabled,
		/* The stills are signed for 6 hours. */
		staleTime: 60 * 60_000,
	});
}

export function isIndexing(index: MediaIndex | undefined) {
	return index?.status === "queued" || index?.status === "running";
}

export function useMediaIndex(videoId: string) {
	const queryClient = useQueryClient();
	return useQuery({
		queryKey: mediaIndexKey(videoId),
		queryFn: async ({ signal }) => {
			const previous = queryClient.getQueryData<MediaIndex>(mediaIndexKey(videoId));
			const { index } = await api<{ index: MediaIndex }>(`${videoPath(videoId)}/index`, { signal });
			/* A run that just finished brings new shots. */
			if (isIndexing(previous) && !isIndexing(index))
				void queryClient.invalidateQueries({ queryKey: shotsKey(videoId) });
			return index;
		},
		refetchInterval: (query) => (isIndexing(query.state.data) ? INDEX_POLL_MS : false),
	});
}

/** Rebuilds the index (and asks Mux for shots if the video never had them). */
export function useReindex() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (videoId: string) =>
			api<{ index: MediaIndex }>(`${videoPath(videoId)}/index`, {
				method: "POST",
				body: { requestShots: true },
			}).then((r) => r.index),
		onSuccess: (index) => queryClient.setQueryData(mediaIndexKey(index.videoId), index),
	});
}

/** A shot's tags and people, conditional on its etag; the grid updates at once. */
export function useUpdateShot() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({ shot, patch }: { shot: Shot; patch: { tags?: string[]; people?: string[] } }) =>
			api<{ shot: Shot }>(`/api/shots/${encodeURIComponent(shot.id)}`, {
				method: "PATCH",
				body: patch,
				ifMatch: shot.etag,
			}).then((r) => r.shot),
		onMutate: async ({ shot, patch }) => {
			const key = shotsKey(shot.videoId);
			await queryClient.cancelQueries({ queryKey: key });
			const previous = queryClient.getQueryData<Shot[]>(key);
			queryClient.setQueryData<Shot[]>(key, (shots) =>
				shots?.map((entry) => (entry.id === shot.id ? { ...entry, ...patch } : entry)),
			);
			return { previous };
		},
		onSuccess: (next) =>
			queryClient.setQueryData<Shot[]>(shotsKey(next.videoId), (shots) =>
				shots?.map((entry) => (entry.id === next.id ? next : entry)),
			),
		onError: (_error, { shot }, context) => {
			if (context?.previous) queryClient.setQueryData(shotsKey(shot.videoId), context.previous);
			void queryClient.invalidateQueries({ queryKey: shotsKey(shot.videoId) });
		},
	});
}
