import { keepPreviousData, queryOptions, useQuery } from "@tanstack/react-query";
import { api } from "#/lib/api.ts";
import { type PlaybackSession, playbackSessionSchema, QUERY_KEYS } from "#shared/contract.ts";

/* Signed Mux playback: the Worker mints playback, thumbnail and storyboard
   tokens with the max resolution as a claim (the URL parameter is ignored
   for signed IDs). A session is refetched shortly before it expires, and
   switching quality fetches a session for the new cap while the old one
   keeps playing. */

export type MaxResolution = PlaybackSession["maxResolution"];

/** Refresh this long before the tokens expire (or at 80% of a short lifetime). */
const REFRESH_MARGIN_MS = 2 * 60_000;
const MIN_REFRESH_MS = 5_000;

function msUntilRefresh(session: PlaybackSession | undefined, fetchedAt: number) {
	if (!session) return 0;
	const lifetime = session.expiresAt - fetchedAt;
	const margin = Math.min(REFRESH_MARGIN_MS, Math.max(0, lifetime) * 0.2);
	return Math.max(0, session.expiresAt - margin - Date.now());
}

export function playbackQueryOptions(videoId: string, maxResolution: MaxResolution) {
	return queryOptions({
		queryKey: QUERY_KEYS.playback(videoId, maxResolution),
		queryFn: async ({ signal }) =>
			playbackSessionSchema.parse(
				await api<unknown>(
					`/api/videos/${encodeURIComponent(videoId)}/playback?maxResolution=${maxResolution}`,
					{ signal },
				),
			),
		staleTime: (query) => msUntilRefresh(query.state.data, query.state.dataUpdatedAt),
		refetchInterval: (query) =>
			query.state.data
				? Math.max(MIN_REFRESH_MS, msUntilRefresh(query.state.data, query.state.dataUpdatedAt))
				: false,
		refetchIntervalInBackground: true,
		// Tokens are worthless once expired; never serve them from an old cache entry.
		gcTime: REFRESH_MARGIN_MS,
	});
}

/**
 * The session for `maxResolution`. While a session for a new cap loads, the
 * previous one stays in `data` (`isPlaceholderData`), so the player keeps
 * playing until the new tokens arrive.
 */
export function usePlaybackSession(videoId: string, maxResolution: MaxResolution, enabled: boolean) {
	return useQuery({
		...playbackQueryOptions(videoId, maxResolution),
		enabled,
		placeholderData: keepPreviousData,
	});
}
