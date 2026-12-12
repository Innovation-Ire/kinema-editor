// Registry entries for comments: the team-wide list, create, read, edit and
// resolve, delete, and bulk. Handlers: apps/worker/api/comments.ts.
import { z } from "zod";
import type { Annotation } from "../annotations.ts";
import {
	bulkCommentsBody,
	bulkCommentsResultSchema,
	type Comment,
	type CommentExpanded,
	commentExpandedSchema,
	commentSchema,
	createCommentBody,
	type DeleteResult,
	deleteResultSchema,
	listOf,
	updateCommentBody,
} from "../contract.ts";
import { lazySchema } from "../lazy.ts";
import type { Operation } from "../operations.ts";
import { boolParam, dryRunQuery, epochMsParam, expandParam, pageQuery } from "../query.ts";
import { TIMECODE_FORMS } from "../timecode.ts";
import {
	EX_AGENT_COMMENT,
	EX_COMMENT,
	EX_FOLDER,
	EX_REPLY,
	EX_USER,
	EX_VIDEO,
	exError,
	summary,
	T0,
} from "./examples.ts";

const COMMENT_EXPANDS = ["replies", "video"] as const;

const commentParams = lazySchema(() =>
	z.object({
		commentId: z.string().min(1).describe("The comment's id (a top-level note or a reply)."),
	}),
);

const expandQuery = {
	expand: lazySchema(() =>
		expandParam(COMMENT_EXPANDS).describe(
			"Comma-separated: replies (the thread under the comment, oldest first), video (a VideoSummary).",
		),
	),
};

const listQuery = lazySchema(() =>
	z.object({
		video: z.string().min(1).optional().describe("Only comments on this video (one version or variant)."),
		stack: z
			.string()
			.min(1)
			.optional()
			.describe(
				"Only comments on every version and variant of this stack (a stackId, or any video id in it).",
			),
		folder: z.string().min(1).optional().describe("Only comments on videos directly in this folder."),
		ancestor: z
			.string()
			.min(1)
			.optional()
			.describe("Only comments on videos in this folder or anywhere below it."),
		status: z
			.enum(["open", "resolved"])
			.optional()
			.describe(
				"open or resolved. A thread's status is its top-level comment's; replies match when their thread does.",
			),
		author: z.string().min(1).optional().describe("Only comments by this user id, or me."),
		mentions: z
			.string()
			.min(1)
			.optional()
			.describe(
				'Only comments mentioning this user (a user id, or me): the text contains "@" followed by their full name or their email\'s local part, ignoring case.',
			),
		after: epochMsParam.optional().describe("Only comments created after this time, epoch milliseconds."),
		q: z
			.string()
			.trim()
			.min(1)
			.max(200)
			.optional()
			.describe("Only comments whose text contains this, ignoring case."),
		topLevel: boolParam
			.optional()
			.describe("true: top-level notes only (no replies). false: replies only. Omit for both."),
		sort: z
			.enum(["-created", "created", "time"])
			.default("-created")
			.describe(
				"-created (newest first, the default), created (oldest first) or time (by timestampSeconds, then creation; natural for one video).",
			),
		...expandQuery,
		...pageQuery,
	}),
);

/** An arrow and a circled area, as an agent might draw them. */
const EX_ANNOTATION: Annotation = {
	v: 1,
	shapes: [
		{ type: "arrow", color: "red", width: 0.004, from: [0.62, 0.2], to: [0.48, 0.38] },
		{ type: "ellipse", color: "red", width: 0.004, x: 0.38, y: 0.34, w: 0.18, h: 0.12, label: "Logo" },
	],
};

const EX_RANGE_COMMENT: Comment = {
	...EX_AGENT_COMMENT,
	id: "c_title_hold",
	text: "Hold the title card until the music lands.",
	annotation: EX_ANNOTATION,
};

const EX_THREAD: CommentExpanded = {
	...EX_COMMENT,
	replies: { data: [EX_REPLY], truncated: false },
	video: summary(EX_VIDEO),
};

const EX_RESOLVED: Comment = { ...EX_COMMENT, resolved: true, updatedAt: T0, etag: String(T0) };

const EX_EDITED_TEXT = "Logo is too small; scale it to 120%.";

const deleteResult = (dryRun: boolean): DeleteResult => ({
	id: EX_COMMENT.id,
	dryRun,
	deleted: !dryRun,
	removes: { folders: 0, videos: 0, comments: 2, files: 0, bytes: 0 },
	folderIds: [],
	videoIds: [],
	commentIds: [EX_COMMENT.id, EX_REPLY.id],
});

export const COMMENT_OPERATIONS = [
	{
		id: "comments.list",
		method: "GET",
		path: "/comments",
		scope: "comments:read",
		access: "filtered",
		summary: "List comments across the team, filtered and paged",
		description:
			"Every comment you can see, team-wide, as { data, nextCursor }. Narrow by video, stack (all versions and variants of a cut), folder (direct) or ancestor (a whole subtree), status (open or resolved, judged per thread), author, mentions, after (epoch ms), q (text contains) and topLevel. " +
			"Use it for review queues (status=open&ancestor=<folder>), what changed since a time (after=), or an agent's own notes (author=me). " +
			"For one video's notes in playback order use video=<id>&sort=time; to fetch a video together with its notes use GET /videos/:id?expand=comments; to find words across folders, videos, comments and transcripts at once use GET /search. " +
			"Positions are seconds (timestampSeconds) plus timecode. expand=replies inlines up to 50 replies under each top-level comment (truncated says there are more). A folder-limited key only sees comments on videos inside its folders, whatever the filters name.",
		query: listQuery,
		status: 200,
		response: lazySchema(() => listOf(commentExpandedSchema)),
		expand: COMMENT_EXPANDS,
		events: [],
		errors: ["invalid_query", "invalid_cursor", "invalid_expand"],
		examples: [
			{
				title: "Open threads in a folder's subtree, with their replies",
				query: { ancestor: EX_FOLDER.id, status: "open", topLevel: true, expand: "replies,video", limit: 20 },
				response: { status: 200, body: { data: [EX_THREAD], nextCursor: null } },
			},
			{
				title: "One video's notes in playback order",
				query: { video: EX_VIDEO.id, sort: "time", limit: 3 },
				response: {
					status: 200,
					body: { data: [EX_COMMENT, EX_REPLY, EX_AGENT_COMMENT], nextCursor: "eyJvIjozfQ" },
				},
			},
			{
				title: "Open notes that mention me",
				query: { mentions: "me", status: "open" },
				response: {
					status: 200,
					body: {
						data: [{ ...EX_REPLY, text: `@${EX_USER.name} can you check the logo?` }],
						nextCursor: null,
					},
				},
			},
		],
	},
	{
		id: "comments.create",
		method: "POST",
		path: "/comments",
		scope: "comments:write",
		access: "filtered",
		summary: "Post a comment or reply on a video",
		description:
			"Posts a note on one video (one version or variant; videoId in the body). Place it with timestampSeconds (seconds from the start) or timecode (" +
			TIMECODE_FORMS +
			"; frames need the video's frame rate); a range (start and end seconds) marks a span and, without a time, places the note at its start; a reply defaults to its parent's time, anything else to 0. " +
			"parentId makes it a reply; the parent must be on the same video. annotation adds a drawing on the frame (shared/annotations.ts, at most 64 KB). attachmentIds puts files on it (upload them first with POST /videos/:videoId/attachments). " +
			"Comments posted with an API key carry author.via (the key), so people can tell agent notes apart. Viewers can comment. To post many notes, or to resolve and delete in the same call, use POST /comments/bulk.",
		body: createCommentBody,
		status: 201,
		response: lazySchema(() => z.object({ comment: commentSchema })),
		events: ["comment.created"],
		bodyRules: {
			videos: [{ field: "videoId", action: "comment on a video" }],
			comments: [{ field: "parentId", action: "reply to a comment" }],
		},
		errors: [
			"invalid_body",
			"invalid_timecode",
			"invalid_parent",
			"invalid_attachment",
			"not_found",
			"outside_key_constraints",
		],
		examples: [
			{
				title: "A note at a frame",
				body: { videoId: EX_VIDEO.id, timecode: "00:00:12:12", text: EX_COMMENT.text },
				response: { status: 201, body: { comment: EX_COMMENT } },
			},
			{
				title: "An agent's note on a span, with a drawing",
				body: {
					videoId: EX_VIDEO.id,
					range: { start: 41.2, end: 45 },
					text: EX_RANGE_COMMENT.text,
					annotation: EX_ANNOTATION,
				},
				response: { status: 201, body: { comment: EX_RANGE_COMMENT } },
			},
			{
				title: "A reply (its time defaults to the parent's)",
				body: { videoId: EX_VIDEO.id, parentId: EX_COMMENT.id, text: EX_REPLY.text },
				response: { status: 201, body: { comment: EX_REPLY } },
			},
			{
				title: "Frames past the frame rate",
				body: { videoId: EX_VIDEO.id, timecode: "00:00:12:30", text: "Here." },
				response: {
					status: 400,
					body: exError(
						"invalid_timecode",
						'Timecode "00:00:12:30" can\'t be used: a field is out of range (minutes and seconds under 60, frames under the frame rate).',
					),
				},
			},
		],
	},
	{
		id: "comments.get",
		method: "GET",
		path: "/comments/:commentId",
		scope: "comments:read",
		access: "path",
		summary: "Get one comment, optionally with its thread and video",
		description:
			"One comment by id, as { comment }, with an ETag header (also etag in the body) for a conditional PATCH. " +
			"expand=replies inlines every reply under it at any depth, oldest first (up to 200; truncated says there are more); expand=video adds a VideoSummary. " +
			"Use it to follow up a comment.* event or a search hit; use GET /comments to list many.",
		params: commentParams,
		query: lazySchema(() => z.object(expandQuery)),
		status: 200,
		response: lazySchema(() => z.object({ comment: commentExpandedSchema })),
		expand: COMMENT_EXPANDS,
		events: [],
		errors: ["not_found", "invalid_expand"],
		examples: [
			{
				params: { commentId: EX_COMMENT.id },
				query: { expand: "replies,video" },
				response: { status: 200, body: { comment: EX_THREAD } },
			},
			{
				title: "A comment posted by an agent's API key",
				params: { commentId: EX_AGENT_COMMENT.id },
				response: { status: 200, body: { comment: EX_AGENT_COMMENT } },
			},
		],
	},
	{
		id: "comments.update",
		method: "PATCH",
		path: "/comments/:commentId",
		scope: "comments:write",
		access: "path",
		summary: "Edit a comment, or resolve or reopen it",
		description:
			"Changes text, range and annotation (the author only; needs comments:write) and/or resolved (members and admins; needs comments:resolve, and only that when resolved is the only field). " +
			"Resolving a top-level comment resolves its thread for status filters. editedAt is set only when the text really changes; a PATCH that changes nothing writes nothing. " +
			"Send If-Match with the etag to avoid overwriting someone else's change (412 when stale). To resolve or reopen many comments at once use POST /comments/bulk.",
		params: commentParams,
		body: updateCommentBody,
		status: 200,
		response: lazySchema(() => z.object({ comment: commentSchema })),
		events: ["comment.updated", "comment.resolved", "comment.reopened"],
		bodyScopes: {
			text: "comments:write",
			range: "comments:write",
			annotation: "comments:write",
			resolved: "comments:resolve",
		},
		ifMatch: true,
		errors: ["not_found", "forbidden", "insufficient_scope", "precondition_failed", "invalid_body"],
		examples: [
			{
				title: "Resolve",
				params: { commentId: EX_COMMENT.id },
				headers: { "If-Match": EX_COMMENT.etag },
				body: { resolved: true },
				response: { status: 200, body: { comment: EX_RESOLVED } },
			},
			{
				title: "Edit the text",
				params: { commentId: EX_COMMENT.id },
				body: { text: EX_EDITED_TEXT },
				response: {
					status: 200,
					body: {
						comment: { ...EX_COMMENT, text: EX_EDITED_TEXT, updatedAt: T0, editedAt: T0, etag: String(T0) },
					},
				},
			},
			{
				title: "Someone else's text",
				params: { commentId: EX_COMMENT.id },
				body: { text: "Changed." },
				response: {
					status: 403,
					body: exError(
						"forbidden",
						"Only the author can change a comment's text.",
						"Reply instead, or ask the author to edit it.",
					),
				},
			},
		],
	},
	{
		id: "comments.delete",
		method: "DELETE",
		path: "/comments/:commentId",
		scope: "comments:delete",
		access: "path",
		summary: "Delete a comment and every reply under it",
		description:
			"Deletes the comment and its replies at any depth. Authors can delete their own; admins can delete anyone's. " +
			"?dryRun=true deletes nothing and returns what would go. The result lists every removed comment id (commentIds) and their count (removes.comments). " +
			"To close a discussion without losing it, resolve it instead (PATCH resolved: true).",
		params: commentParams,
		query: lazySchema(() => z.object(dryRunQuery)),
		status: 200,
		response: deleteResultSchema,
		events: ["comment.deleted"],
		dryRun: true,
		errors: ["not_found", "forbidden"],
		examples: [
			{
				params: { commentId: EX_COMMENT.id },
				response: { status: 200, body: deleteResult(false) },
			},
			{
				title: "Dry run",
				params: { commentId: EX_COMMENT.id },
				query: { dryRun: true },
				response: { status: 200, body: deleteResult(true) },
			},
		],
	},
	{
		id: "comments.bulk",
		method: "POST",
		path: "/comments/bulk",
		scope: "comments:write",
		access: "filtered",
		summary: "Post, resolve, reopen and delete many comments at once",
		description:
			"All or nothing: every item is checked first (each id must exist, else 404 naming it; per-item role rules, else 403), then everything is written in one transaction. " +
			"create takes up to 100 POST /comments bodies; resolve, reopen and delete take up to 500 ids each (delete removes replies too). Each part needs its own scope: create comments:write, resolve and reopen comments:resolve, delete comments:delete. " +
			"?dryRun=true checks everything and returns what would happen without writing. Comments already in the asked state come back unchanged and emit nothing; each changed comment emits its own event. " +
			"Prefer it to POST /batch for comment work: one validation pass and one transaction instead of independent requests.",
		query: lazySchema(() => z.object(dryRunQuery)),
		body: bulkCommentsBody,
		status: 200,
		response: bulkCommentsResultSchema,
		events: ["comment.created", "comment.resolved", "comment.reopened", "comment.deleted"],
		bodyScopes: {
			create: "comments:write",
			resolve: "comments:resolve",
			reopen: "comments:resolve",
			delete: "comments:delete",
		},
		bodyRules: {
			videos: [{ field: "create.*.videoId", action: "comment on a video" }],
			comments: [
				{ field: "create.*.parentId", action: "reply to a comment" },
				{ field: "resolve", action: "resolve a comment" },
				{ field: "reopen", action: "reopen a comment" },
				{ field: "delete", action: "delete a comment" },
			],
		},
		dryRun: true,
		errors: [
			"invalid_body",
			"invalid_timecode",
			"invalid_parent",
			"not_found",
			"forbidden",
			"insufficient_scope",
			"outside_key_constraints",
		],
		examples: [
			{
				title: "An agent posts two notes and resolves one it checked",
				body: {
					create: [
						{
							videoId: EX_VIDEO.id,
							timecode: "00:00:41:04",
							range: { start: 41.2, end: 45 },
							text: EX_AGENT_COMMENT.text,
						},
						{ videoId: EX_VIDEO.id, parentId: EX_COMMENT.id, text: EX_REPLY.text },
					],
					resolve: [EX_COMMENT.id],
				},
				response: {
					status: 200,
					body: {
						dryRun: false,
						created: [EX_AGENT_COMMENT, EX_REPLY],
						resolved: [EX_RESOLVED],
						reopened: [],
						deleted: [],
					},
				},
			},
			{
				title: "Dry run of a cleanup",
				query: { dryRun: true },
				body: { delete: [EX_COMMENT.id] },
				response: {
					status: 200,
					body: {
						dryRun: true,
						created: [],
						resolved: [],
						reopened: [],
						deleted: [EX_COMMENT.id, EX_REPLY.id],
					},
				},
			},
			{
				title: "One unknown id fails the whole request",
				body: { resolve: [EX_COMMENT.id, "c_missing"] },
				response: { status: 404, body: exError("not_found", "resolve: Comment c_missing not found.") },
			},
		],
	},
] as const satisfies readonly Operation[];
