import { useCallback } from "react";
import { ReactionBar, ReactionPicker } from "#/components/molecules/review/reactions.tsx";
import { toastApiError } from "#/lib/api-errors.ts";
import { isOptimisticComment } from "#/lib/queries/comments.ts";
import { type ReactionsByComment, useToggleReaction, useVideoReactions } from "#/lib/queries/social.ts";
import type { Comment, UserSummary } from "#shared/contract.ts";
import type { ReactionSummary } from "#shared/operations/social.ts";

/* Reactions wired to the video's one reactions query. Each row's bar and
   picker select only that comment's reactions from it, so a toggle
   re-renders the one row it changed, not the list. */

const NONE: readonly ReactionSummary[] = [];

function useCommentReactions(videoId: string, commentId: string) {
	const select = useCallback((map: ReactionsByComment) => map.get(commentId) ?? NONE, [commentId]);
	return useVideoReactions(videoId, true, select).data ?? NONE;
}

function useToggle(videoId: string, comment: Comment, me: UserSummary | undefined) {
	const toggle = useToggleReaction(videoId, me);
	return (emoji: string, add: boolean) =>
		toggle.mutate(
			{ commentId: comment.id, emoji, add },
			{ onError: (error) => toastApiError("Couldn’t update your reaction", error) },
		);
}

function Bar({ videoId, comment, me }: { videoId: string; comment: Comment; me: UserSummary | undefined }) {
	const reactions = useCommentReactions(videoId, comment.id);
	const onToggle = useToggle(videoId, comment, me);
	return <ReactionBar reactions={reactions} onToggle={onToggle} disabled={me === undefined} />;
}

function Picker({
	videoId,
	comment,
	me,
}: {
	videoId: string;
	comment: Comment;
	me: UserSummary | undefined;
}) {
	const reactions = useCommentReactions(videoId, comment.id);
	const onToggle = useToggle(videoId, comment, me);
	const mine = new Set(reactions.filter((entry) => entry.mine).map((entry) => entry.emoji));
	return <ReactionPicker mine={mine} onToggle={onToggle} disabled={me === undefined} />;
}

/** CommentList's `reactionsFor`: the bar under the body and the react key in the row's actions. */
export function useReactionsFor(videoId: string, me: UserSummary | undefined) {
	return useCallback(
		(comment: Comment) =>
			isOptimisticComment(comment)
				? undefined
				: {
						bar: <Bar videoId={videoId} comment={comment} me={me} />,
						trigger: <Picker videoId={videoId} comment={comment} me={me} />,
					},
		[videoId, me],
	);
}
