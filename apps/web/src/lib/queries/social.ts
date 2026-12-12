import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, fetchAll } from "#/lib/api.ts";
import type { TimeRange, UserSummary } from "#shared/contract.ts";
import type { CommentReactions, ReactionSummary, VideoView } from "#shared/operations/social.ts";

/* Seen-by and reactions for the video page (shared/operations/social.ts).

   Views: the player sends a heartbeat (POST /videos/:id/views) while it
   plays; the server merges the ranges and skips no-op writes. The Info
   tab lists every member (members=all): who watched, how much, and who
   hasn't. A recorded heartbeat updates your own row in place.

   Reactions: one call for the whole video (GET /videos/:id/reactions),
   kept as a map by comment. Adding or removing one shows at once and
   rolls back on failure; the response (that comment's reactions) settles
   it. */

const videoPath = (videoId: string) => `/api/videos/${encodeURIComponent(videoId)}`;

/* ---- Views -------------------------------------------------------------- */

export const viewsKey = (videoId: string) => ["views", videoId] as const;

export function useVideoViews(videoId: string, enabled = true) {
	return useQuery({
		queryKey: viewsKey(videoId),
		queryFn: ({ signal }) => fetchAll<VideoView>(`${videoPath(videoId)}/views?members=all`, { signal }),
		enabled,
		staleTime: 30_000,
	});
}

export type ViewHeartbeat = {
	positionSeconds: number;
	watchedRanges?: TimeRange[];
	completed?: boolean;
};

export function useRecordView(videoId: string) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({ beat, keepalive }: { beat: ViewHeartbeat; keepalive?: boolean }) =>
			api<{ view: VideoView; recorded: boolean }>(`${videoPath(videoId)}/views`, {
				body: beat,
				keepalive,
			}),
		onSuccess: ({ view, recorded }) => {
			if (!recorded) return;
			queryClient.setQueryData<VideoView[]>(viewsKey(videoId), (views) => {
				if (!views) return views;
				const rest = views.filter((entry) => entry.user.id !== view.user.id);
				return [view, ...rest];
			});
		},
	});
}

/* ---- Reactions ---------------------------------------------------------- */

export const reactionsKey = (videoId: string) => ["reactions", videoId] as const;

export type ReactionsByComment = ReadonlyMap<string, readonly ReactionSummary[]>;

const EMPTY: ReactionsByComment = new Map();

/** The whole video's reactions; `select` narrows it (one row reads one comment's). */
export function useVideoReactions<T = ReactionsByComment>(
	videoId: string,
	enabled = true,
	select?: (map: ReactionsByComment) => T,
) {
	return useQuery({
		queryKey: reactionsKey(videoId),
		queryFn: async ({ signal }): Promise<ReactionsByComment> => {
			const list = await fetchAll<CommentReactions>(`${videoPath(videoId)}/reactions`, { signal });
			return new Map(list.map((entry) => [entry.commentId, entry.reactions]));
		},
		enabled,
		select,
		staleTime: 30_000,
	});
}

/** The comment's reactions with yours toggled for `emoji`. */
export function toggleReaction(
	reactions: readonly ReactionSummary[],
	emoji: string,
	add: boolean,
	me: UserSummary | undefined,
): ReactionSummary[] {
	const found = reactions.find((entry) => entry.emoji === emoji);
	if (add) {
		if (found?.mine) return [...reactions];
		const users = me ? [...(found?.users ?? []), me] : (found?.users ?? []);
		if (found)
			return reactions.map((entry) =>
				entry === found ? { ...entry, count: entry.count + 1, mine: true, users } : entry,
			);
		return [...reactions, { emoji, count: 1, mine: true, users }];
	}
	if (!found?.mine) return [...reactions];
	if (found.count <= 1) return reactions.filter((entry) => entry !== found);
	return reactions.map((entry) =>
		entry === found
			? {
					...entry,
					count: entry.count - 1,
					mine: false,
					users: entry.users.filter((user) => user.id !== me?.id),
				}
			: entry,
	);
}

export function useToggleReaction(videoId: string, me: UserSummary | undefined) {
	const queryClient = useQueryClient();
	const key = reactionsKey(videoId);
	const write = (commentId: string, reactions: readonly ReactionSummary[]) =>
		queryClient.setQueryData<ReactionsByComment>(key, (map) => {
			const next = new Map(map ?? EMPTY);
			if (reactions.length === 0) next.delete(commentId);
			else next.set(commentId, reactions);
			return next;
		});
	return useMutation({
		mutationFn: ({ commentId, emoji, add }: { commentId: string; emoji: string; add: boolean }) =>
			api<CommentReactions>(
				`/api/comments/${encodeURIComponent(commentId)}/reactions/${encodeURIComponent(emoji)}`,
				{ method: add ? "POST" : "DELETE" },
			),
		onMutate: async ({ commentId, emoji, add }) => {
			await queryClient.cancelQueries({ queryKey: key });
			const previous = queryClient.getQueryData<ReactionsByComment>(key);
			write(commentId, toggleReaction(previous?.get(commentId) ?? [], emoji, add, me));
			return { previous };
		},
		onSuccess: (result) => write(result.commentId, result.reactions),
		onError: (_error, _input, context) => {
			if (context?.previous) queryClient.setQueryData(key, context.previous);
			void queryClient.invalidateQueries({ queryKey: key });
		},
	});
}
