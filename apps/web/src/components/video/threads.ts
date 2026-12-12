import type { Comment, Role, UserSummary } from "#shared/contract.ts";

export type CommentThread = { comment: Comment; replies: Comment[] };

export type CommentFilter = "all" | "open" | "resolved";

/** Threads in timecode order (then oldest first); replies oldest first.
 * A reply whose parent is gone is dropped, as the server deletes them together. */
export function buildThreads(comments: Comment[]): CommentThread[] {
	const replies = new Map<string, Comment[]>();
	const roots: Comment[] = [];
	for (const comment of comments) {
		if (comment.parentId === null) roots.push(comment);
		else replies.set(comment.parentId, [...(replies.get(comment.parentId) ?? []), comment]);
	}
	roots.sort((a, b) => a.timestampSeconds - b.timestampSeconds || a.createdAt - b.createdAt);
	return roots.map((comment) => ({
		comment,
		replies: (replies.get(comment.id) ?? []).sort((a, b) => a.createdAt - b.createdAt),
	}));
}

export function filterThreads(threads: CommentThread[], filter: CommentFilter) {
	if (filter === "all") return threads;
	return threads.filter(({ comment }) => comment.resolved === (filter === "resolved"));
}

/** Who may do what with comments: anyone can comment, members and admins
 * resolve, authors and admins edit and delete. */
export type CommentPermissions = {
	canResolve: boolean;
	canModify: (comment: Comment) => boolean;
};

export function commentPermissions(me: (UserSummary & { role: Role }) | undefined): CommentPermissions {
	return {
		canResolve: me !== undefined && me.role !== "viewer",
		canModify: (comment) => me !== undefined && (me.role === "admin" || comment.author.id === me.id),
	};
}
