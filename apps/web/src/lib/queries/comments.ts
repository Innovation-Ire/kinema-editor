import { type QueryClient, queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, fetchAll } from "#/lib/api.ts";
import { attachmentsKey } from "#/lib/queries/attachments.ts";
import type { VideoPageData } from "#/lib/queries/video.ts";
import type { Annotation } from "#shared/annotations.ts";
import {
	type Comment,
	type CommentAttachment,
	type CommentAuthor,
	type DeleteResult,
	QUERY_KEYS,
	type TimeRange,
	type UserSummary,
} from "#shared/contract.ts";
import { formatFullTimecode } from "#shared/timecode.ts";

/* A video's comments, flat (replies carry parentId), in timestamp order:
   every page of GET /comments?video=…&sort=time, since the timeline and the
   panel need the whole discussion. Creating, resolving, editing and deleting
   all show at once and roll back on failure; the VideoRoom signal refetches
   when someone else changes them. Annotations and ranges are stored by the
   server, replies included. */

export const OPTIMISTIC_COMMENT_PREFIX = "optimistic:";

export function isOptimisticComment(comment: Comment) {
	return comment.id.startsWith(OPTIMISTIC_COMMENT_PREFIX);
}

export type VideoComments = { data: Comment[] };

/** One video's discussion. */
export const commentsKey = (videoId: string) => QUERY_KEYS.comments(`video=${videoId}`);
const commentPath = (commentId: string) => `/api/comments/${encodeURIComponent(commentId)}`;

export function commentsQueryOptions(videoId: string) {
	return queryOptions({
		queryKey: commentsKey(videoId),
		queryFn: async ({ signal }): Promise<VideoComments> => ({
			data: await fetchAll<Comment>(`/api/comments?video=${encodeURIComponent(videoId)}&sort=time`, {
				signal,
			}),
		}),
	});
}

export function useComments(videoId: string) {
	return useQuery(commentsQueryOptions(videoId));
}

type Snapshot = { previous: VideoComments | undefined };

async function edit(
	queryClient: QueryClient,
	videoId: string,
	change: (comments: Comment[]) => Comment[],
): Promise<Snapshot> {
	const key = commentsKey(videoId);
	await queryClient.cancelQueries({ queryKey: key });
	const previous = queryClient.getQueryData<VideoComments>(key);
	if (previous) queryClient.setQueryData<VideoComments>(key, { data: change(previous.data) });
	return { previous };
}

function rollback(queryClient: QueryClient, videoId: string, snapshot: Snapshot | undefined) {
	if (snapshot?.previous) queryClient.setQueryData(commentsKey(videoId), snapshot.previous);
}

function replace(queryClient: QueryClient, videoId: string, comment: Comment, optimisticId?: string) {
	queryClient.setQueryData<VideoComments>(commentsKey(videoId), (data) => {
		if (!data) return data;
		if (optimisticId && data.data.some((entry) => entry.id === comment.id))
			return { data: data.data.filter((entry) => entry.id !== optimisticId) };
		return {
			data: data.data.map((entry) =>
				entry.id === comment.id || entry.id === optimisticId ? comment : entry,
			),
		};
	});
}

/* The video carries comment counts (headers, folder grid). */
function settle(queryClient: QueryClient, videoId: string) {
	void queryClient.invalidateQueries({ queryKey: commentsKey(videoId) });
	void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.video(videoId) });
}

export type CreateCommentInput = {
	text: string;
	timestampSeconds: number;
	parentId?: string | null;
	/** A note about a stretch rather than a moment (top-level comments). */
	range?: TimeRange;
	/** A drawing on the frame (shared/annotations.ts). */
	annotation?: Annotation;
	/** Uploaded, completed files (lib/queries/attachments.ts) to post with it. */
	attachments?: CommentAttachment[];
};

export function useCreateComment(videoId: string, author: UserSummary | undefined) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({ attachments, ...input }: CreateCommentInput) =>
			api<{ comment: Comment }>("/api/comments", {
				body: {
					videoId,
					...input,
					...(attachments?.length ? { attachmentIds: attachments.map((a) => a.id) } : {}),
				},
				idempotencyKey: crypto.randomUUID(),
			}),
		onMutate: (input) => {
			const now = Date.now();
			const video = queryClient.getQueryData<VideoPageData>(QUERY_KEYS.video(videoId))?.video;
			const by: CommentAuthor = {
				...(author ?? { id: "", name: "You", email: "", avatarUrl: null }),
				via: null,
			};
			const optimistic: Comment = {
				id: `${OPTIMISTIC_COMMENT_PREFIX}${crypto.randomUUID()}`,
				videoId,
				stackId: video?.stackId ?? videoId,
				folderId: video?.folderId ?? "",
				parentId: input.parentId ?? null,
				author: by,
				text: input.text,
				timestampSeconds: input.range?.start ?? input.timestampSeconds,
				timecode: formatFullTimecode(input.range?.start ?? input.timestampSeconds, video?.frameRate ?? null),
				range: input.range ?? null,
				annotation: input.annotation ?? null,
				resolved: false,
				createdAt: now,
				updatedAt: now,
				editedAt: null,
				etag: String(now),
				// The server resolves @-handles; the real comment replaces this one.
				mentions: [],
				attachments: input.attachments ?? [],
			};
			return edit(queryClient, videoId, (comments) => [...comments, optimistic]).then((snapshot) => ({
				...snapshot,
				optimisticId: optimistic.id,
			}));
		},
		onSuccess: ({ comment }, input, context) => {
			replace(queryClient, videoId, comment, context?.optimisticId);
			// Its files' signed URLs.
			if (input.attachments?.length)
				void queryClient.invalidateQueries({ queryKey: attachmentsKey(videoId) });
		},
		onError: (_error, _input, context) => rollback(queryClient, videoId, context),
		onSettled: () => settle(queryClient, videoId),
	});
}

export type UpdateCommentInput = {
	commentId: string;
	text?: string;
	resolved?: boolean;
	range?: TimeRange | null;
	annotation?: Annotation | null;
};

/* Each write sends the comment's etag (If-Match) as this tab last saw it; a
   412 means someone changed it first, and main.tsx refetches. */
export function useUpdateComment(videoId: string) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({ commentId, ...patch }: UpdateCommentInput) => {
			const etag = queryClient
				.getQueryData<VideoComments>(commentsKey(videoId))
				?.data.find((comment) => comment.id === commentId)?.etag;
			return api<{ comment: Comment }>(commentPath(commentId), {
				method: "PATCH",
				body: patch,
				ifMatch: etag,
			});
		},
		onMutate: ({ commentId, ...patch }) => {
			const now = Date.now();
			return edit(queryClient, videoId, (comments) =>
				comments.map((comment) => {
					if (comment.id !== commentId) return comment;
					// Only a text change counts as an edit; resolving or reopening doesn't.
					const edited = patch.text !== undefined && patch.text !== comment.text;
					return { ...comment, ...patch, updatedAt: now, editedAt: edited ? now : comment.editedAt };
				}),
			);
		},
		onSuccess: ({ comment }) => replace(queryClient, videoId, comment),
		onError: (_error, _input, context) => rollback(queryClient, videoId, context),
		onSettled: () => settle(queryClient, videoId),
	});
}

/** Deleting a thread's first comment deletes its replies with it. */
export function useDeleteComment(videoId: string) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (commentId: string) => api<DeleteResult>(commentPath(commentId), { method: "DELETE" }),
		onMutate: (commentId) =>
			edit(queryClient, videoId, (comments) =>
				comments.filter((comment) => comment.id !== commentId && comment.parentId !== commentId),
			),
		onError: (_error, _commentId, context) => rollback(queryClient, videoId, context),
		onSettled: () => settle(queryClient, videoId),
	});
}
