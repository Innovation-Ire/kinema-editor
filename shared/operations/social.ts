// Registry entries for the social area: seen-by (views), reactions on
// comments, the notifications inbox and notification settings. Schemas for
// these resources live here too (they belong to this area, not the core
// contract). Handlers: apps/worker/api/social.ts; the inbox is filled by
// apps/worker/notify/fanout.ts from the event log.
import { z } from "zod";
import { listOf, timeRangeSchema, userSummarySchema, videoSummarySchema } from "../contract.ts";
import { lazySchema } from "../lazy.ts";
import type { Operation } from "../operations.ts";
import { boolParam, enumListParam, pageQuery } from "../query.ts";
import {
	EX_ADMIN,
	EX_COMMENT,
	EX_FOLDER,
	EX_USER_SUMMARY,
	EX_VIDEO,
	exError,
	summary,
	T0,
} from "./examples.ts";

// ---------------------------------------------------------------------------
// Views (seen-by)

/** Heartbeats closer together than this, adding less than a second of coverage, aren't written. */
export const VIEW_THROTTLE_MS = 5_000;
/** Watching this share of a video marks it completed. */
export const COMPLETED_FRACTION = 0.95;

export const videoViewSchema = lazySchema(() =>
	z
		.object({
			videoId: z.string(),
			user: userSummarySchema,
			watchedSeconds: z.number().describe("Seconds of the video covered by watchedRanges."),
			percentWatched: z
				.number()
				.nullable()
				.describe("watchedSeconds / duration, 0 to 1; null while the duration is unknown."),
			watchedRanges: z.array(timeRangeSchema).describe("Watched spans in seconds, sorted and merged."),
			lastPositionSeconds: z
				.number()
				.nullable()
				.describe("Where they last were; null if they never watched."),
			completed: z
				.boolean()
				.describe("Watched 95% or more, or marked completed (an agent marking it reviewed). Never unset."),
			firstSeenAt: z.number().int().nullable(),
			lastSeenAt: z
				.number()
				.int()
				.nullable()
				.describe("Last recorded heartbeat; null if they never watched."),
		})
		.meta({ id: "VideoView" }),
);
export type VideoView = z.infer<typeof videoViewSchema>;

export const recordViewBody = lazySchema(() =>
	z.object({
		positionSeconds: z.number().min(0).describe("The playhead now, seconds from the start."),
		watchedRanges: z
			.array(timeRangeSchema)
			.max(100)
			.optional()
			.describe(
				"Spans played since the last heartbeat, seconds. Omit to let the server infer the span from the previous position (when the last heartbeat was under a minute ago and the playhead moved forward at most 2x real time).",
			),
		completed: z
			.boolean()
			.optional()
			.describe(
				"true marks the video completed (watched or reviewed) whatever the coverage. false is ignored.",
			),
	}),
);

export const recordViewResultSchema = lazySchema(() =>
	z.object({
		view: videoViewSchema,
		recorded: z
			.boolean()
			.describe(
				"false when throttled: under 5 s since the last write, under 1 s of new coverage and no change to completed.",
			),
	}),
);

export const VIEW_MEMBER_FILTERS = ["viewers", "all", "unseen", "unfinished"] as const;

// ---------------------------------------------------------------------------
// Reactions

/** The quick-pick set, with names usable in the path instead of the emoji. Any other single emoji works too. */
export const REACTION_SET = [
	{ emoji: "👍", names: ["thumbsup", "+1"] },
	{ emoji: "👎", names: ["thumbsdown", "-1"] },
	{ emoji: "❤️", names: ["heart"] },
	{ emoji: "😂", names: ["joy", "laugh"] },
	{ emoji: "🎉", names: ["tada"] },
	{ emoji: "👀", names: ["eyes"] },
	{ emoji: "✅", names: ["check", "white_check_mark"] },
	{ emoji: "🔥", names: ["fire"] },
	{ emoji: "🙏", names: ["pray"] },
] as const;
/** Distinct emoji per comment. */
export const MAX_REACTION_KINDS = 20;

export const reactionSummarySchema = lazySchema(() =>
	z
		.object({
			emoji: z.string(),
			count: z.number().int(),
			mine: z.boolean().describe("You reacted with it."),
			users: z.array(userSummarySchema).describe("Who reacted, oldest first (at most 20)."),
		})
		.meta({ id: "ReactionSummary" }),
);
export type ReactionSummary = z.infer<typeof reactionSummarySchema>;

export const commentReactionsSchema = lazySchema(() =>
	z
		.object({
			commentId: z.string(),
			reactions: z.array(reactionSummarySchema).describe("By first use, oldest first."),
		})
		.meta({ id: "CommentReactions" }),
);
export type CommentReactions = z.infer<typeof commentReactionsSchema>;

// ---------------------------------------------------------------------------
// Notifications

export const NOTIFICATION_TYPES = [
	"mention", // you were @mentioned in a comment (or an edit added you)
	"reply", // a reply to your comment
	"comment_on_upload", // a new top-level comment on a video you uploaded
	"new_version", // a new version or variant (ready to watch) of a stack you commented on
	"comment_resolved", // someone resolved your comment
	"qc_failed", // QC failed on a video you uploaded
] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export const notificationSchema = lazySchema(() =>
	z
		.object({
			id: z.string(),
			type: z.enum(NOTIFICATION_TYPES),
			title: z
				.string()
				.describe('One line, e.g. "Ada mentioned you on Launch film v3". Ready for a system notification.'),
			body: z.string().describe("The comment text (truncated) or what changed."),
			createdAt: z.number().int(),
			readAt: z.number().int().nullable(),
			actor: z
				.object({
					user: userSummarySchema,
					keyId: z.string().nullable(),
					keyName: z.string().nullable().describe("Set when an API key (an agent) did it."),
				})
				.nullable()
				.describe("Who caused it; null for system events (QC)."),
			folderId: z.string().nullable(),
			videoId: z.string().nullable(),
			commentId: z.string().nullable(),
			timestampSeconds: z.number().nullable().describe("Where in the video, for comment notifications."),
			video: videoSummarySchema.nullable(),
			links: z.object({
				app: z.string().describe("Desktop deep link: kinema://video/<id>?t=<seconds>&comment=<id>."),
				web: z.string().describe("The web app at the same moment."),
			}),
			desktop: z
				.boolean()
				.describe("Show it as a system notification: the recipient's settings allow it for this type."),
			eventId: z.number().int().nullable().describe("The event that caused it."),
		})
		.meta({ id: "Notification" }),
);
export type Notification = z.infer<typeof notificationSchema>;

export const notificationListSchema = lazySchema(() =>
	listOf(notificationSchema).extend({
		unreadCount: z.number().int().describe("Unread notifications you can see, for a badge."),
	}),
);
export type NotificationList = z.infer<typeof notificationListSchema>;

export const markReadBody = lazySchema(() =>
	z
		.object({
			ids: z.array(z.string().min(1)).min(1).max(500).optional().describe("These notifications."),
			all: z.literal(true).optional().describe("Every notification you can see."),
			read: z.boolean().default(true).describe("false marks them unread again."),
		})
		.refine((b) => (b.ids === undefined) !== (b.all === undefined), {
			message: "Send ids or all: true (one of them).",
		}),
);

export const markReadResultSchema = lazySchema(() =>
	z.object({
		updated: z.number().int().describe("Notifications whose read state changed."),
		unreadCount: z.number().int(),
	}),
);

const typeSettingSchema = lazySchema(() =>
	z.object({
		inbox: z
			.boolean()
			.describe("Record it in the inbox. false drops it entirely (no desktop notification either)."),
		desktop: z.boolean().describe("Show it as a system notification (desktop app, browser)."),
	}),
);

export const notificationSettingsSchema = lazySchema(() =>
	z
		.object({
			desktop: z.boolean().describe("Master switch for system notifications."),
			types: z.object(
				Object.fromEntries(NOTIFICATION_TYPES.map((t) => [t, typeSettingSchema])) as Record<
					NotificationType,
					typeof typeSettingSchema
				>,
			),
			updatedAt: z.number().int().nullable().describe("null while every setting is the default."),
		})
		.meta({ id: "NotificationSettings" }),
);
export type NotificationSettings = z.infer<typeof notificationSettingsSchema>;

export const DEFAULT_TYPE_SETTINGS: Record<NotificationType, { inbox: boolean; desktop: boolean }> = {
	mention: { inbox: true, desktop: true },
	reply: { inbox: true, desktop: true },
	comment_on_upload: { inbox: true, desktop: true },
	new_version: { inbox: true, desktop: true },
	comment_resolved: { inbox: true, desktop: false },
	qc_failed: { inbox: true, desktop: true },
};

const partialTypeSetting = lazySchema(() =>
	z.object({ inbox: z.boolean().optional(), desktop: z.boolean().optional() }),
);

export const updateNotificationSettingsBody = lazySchema(() =>
	z.object({
		desktop: z.boolean().optional().describe("Master switch for system notifications."),
		types: z
			.object(
				Object.fromEntries(NOTIFICATION_TYPES.map((t) => [t, partialTypeSetting.optional()])) as Record<
					NotificationType,
					z.ZodOptional<typeof partialTypeSetting>
				>,
			)
			.strict()
			.optional()
			.describe("Only the types and fields to change."),
	}),
);

// ---------------------------------------------------------------------------
// Examples

const EX_VIEW: VideoView = {
	videoId: EX_VIDEO.id,
	user: EX_USER_SUMMARY,
	watchedSeconds: 60.5,
	percentWatched: 0.655,
	watchedRanges: [
		{ start: 0, end: 40.5 },
		{ start: 62, end: 82 },
	],
	lastPositionSeconds: 82,
	completed: false,
	firstSeenAt: T0 - 600_000,
	lastSeenAt: T0,
};

const EX_GRACE = { id: EX_ADMIN.id, name: EX_ADMIN.name, email: EX_ADMIN.email, avatarUrl: null };

const EX_UNSEEN: VideoView = {
	videoId: EX_VIDEO.id,
	user: EX_GRACE,
	watchedSeconds: 0,
	percentWatched: 0,
	watchedRanges: [],
	lastPositionSeconds: null,
	completed: false,
	firstSeenAt: null,
	lastSeenAt: null,
};

const EX_REACTIONS: CommentReactions = {
	commentId: EX_COMMENT.id,
	reactions: [
		{ emoji: "👍", count: 2, mine: true, users: [EX_USER_SUMMARY, EX_GRACE] },
		{ emoji: "👀", count: 1, mine: false, users: [EX_GRACE] },
	],
};

const EX_NOTIFICATION: Notification = {
	id: "n_1",
	type: "mention",
	title: `${EX_ADMIN.name} mentioned you on ${EX_VIDEO.title} v3`,
	body: `@${EX_USER_SUMMARY.name} can you check the logo?`,
	createdAt: T0,
	readAt: null,
	actor: { user: EX_GRACE, keyId: null, keyName: null },
	folderId: EX_FOLDER.id,
	videoId: EX_VIDEO.id,
	commentId: "c_logo_q",
	timestampSeconds: 12.5,
	video: summary(EX_VIDEO),
	links: {
		app: `kinema://video/${EX_VIDEO.id}?t=12.5&comment=c_logo_q`,
		web: `https://kinema.example.com/t/kinema/v/${EX_VIDEO.id}?t=12.5&comment=c_logo_q`,
	},
	desktop: true,
	eventId: 1043,
};

const EX_SETTINGS: NotificationSettings = {
	desktop: true,
	types: { ...DEFAULT_TYPE_SETTINGS, new_version: { inbox: true, desktop: false } },
	updatedAt: T0,
};

const videoParams = lazySchema(() =>
	z.object({ videoId: z.string().min(1).describe("The video (one version or variant).") }),
);
const reactionParams = lazySchema(() =>
	z.object({
		commentId: z.string().min(1).describe("The comment (a top-level note or a reply)."),
		emoji: z
			.string()
			.min(1)
			.max(64)
			.describe(
				`One emoji, URL-encoded, or a name: ${REACTION_SET.map((r) => `${r.names[0]} (${r.emoji})`).join(", ")}.`,
			),
	}),
);

const REACTION_WRITE = {
	params: reactionParams,
	scope: "comments:write",
	access: "path",
	status: 200,
	response: commentReactionsSchema,
	errors: ["not_found", "invalid_emoji"],
} as const;

export const SOCIAL_OPERATIONS = [
	{
		id: "views.record",
		method: "POST",
		path: "/videos/:videoId/views",
		scope: "views:write",
		access: "path",
		summary: "Record watch progress on a video (a heartbeat), or mark it watched",
		description:
			"Players call it about every 10 seconds while playing; the server merges the spans into one record per user per video (watched ranges, percent watched, last position) and throttles writes (under 5 s apart and under 1 s of new coverage: recorded false, nothing written). " +
			"An agent that reviewed a video marks it with { positionSeconds: <where it stopped>, completed: true }. completed never resets. " +
			"Read who watched with GET /videos/:videoId/views.",
		params: videoParams,
		body: recordViewBody,
		status: 200,
		response: recordViewResultSchema,
		events: [],
		errors: ["not_found", "invalid_body"],
		examples: [
			{
				title: "A player heartbeat",
				params: { videoId: EX_VIDEO.id },
				body: { positionSeconds: 82, watchedRanges: [{ start: 72, end: 82 }] },
				response: { status: 200, body: { view: EX_VIEW, recorded: true } },
			},
			{
				title: "An agent marks a video reviewed",
				params: { videoId: EX_VIDEO.id },
				body: { positionSeconds: 92.4, completed: true },
				response: {
					status: 200,
					body: { view: { ...EX_VIEW, completed: true, lastPositionSeconds: 92.4 }, recorded: true },
				},
			},
		],
	},
	{
		id: "views.list",
		method: "GET",
		path: "/videos/:videoId/views",
		scope: "videos:read",
		access: "path",
		summary: "List who watched a video, how much and when",
		description:
			"Seen-by for one video (one version or variant), most recent first. members=viewers (default) lists people who watched any of it; all adds every current member who hasn't (empty views); unseen lists members who haven't started; unfinished lists members who haven't completed it (unseen included). " +
			"To check a whole stack, call it for each version's id (GET /videos/:id?expand=versions lists them).",
		params: videoParams,
		query: lazySchema(() =>
			z.object({
				members: z
					.enum(VIEW_MEMBER_FILTERS)
					.default("viewers")
					.describe("viewers (default), all, unseen or unfinished."),
				...pageQuery,
			}),
		),
		status: 200,
		response: lazySchema(() => listOf(videoViewSchema)),
		events: [],
		errors: ["not_found", "invalid_query", "invalid_cursor"],
		examples: [
			{
				params: { videoId: EX_VIDEO.id },
				response: { status: 200, body: { data: [EX_VIEW], nextCursor: null } },
			},
			{
				title: "Who hasn't finished it",
				params: { videoId: EX_VIDEO.id },
				query: { members: "unfinished" },
				response: { status: 200, body: { data: [EX_VIEW, EX_UNSEEN], nextCursor: null } },
			},
		],
	},
	{
		id: "reactions.list",
		method: "GET",
		path: "/videos/:videoId/reactions",
		scope: "comments:read",
		access: "path",
		summary: "List the reactions on every comment of a video",
		description:
			"Every comment on the video that has reactions, with counts per emoji, whether you reacted (mine) and who did. Comments without reactions are left out. One call for a video page; adding or removing a reaction returns that comment's reactions.",
		params: videoParams,
		status: 200,
		response: lazySchema(() => listOf(commentReactionsSchema)),
		events: [],
		errors: ["not_found"],
		examples: [
			{
				params: { videoId: EX_VIDEO.id },
				response: { status: 200, body: { data: [EX_REACTIONS], nextCursor: null } },
			},
		],
	},
	{
		id: "reactions.add",
		method: "POST",
		path: "/comments/:commentId/reactions/:emoji",
		...REACTION_WRITE,
		summary: "React to a comment with an emoji",
		description:
			"Adds your reaction (one per emoji per person; adding it again changes nothing and emits nothing). The emoji is one emoji, URL-encoded, or a name from the quick-pick set (thumbsup, thumbsdown, heart, joy, tada, eyes, check, fire, pray). A comment holds at most 20 different emoji. Returns the comment's reactions.",
		events: ["comment.reaction.added"],
		examples: [
			{
				params: { commentId: EX_COMMENT.id, emoji: "thumbsup" },
				response: { status: 200, body: EX_REACTIONS },
			},
			{
				title: "Not an emoji",
				params: { commentId: EX_COMMENT.id, emoji: "hello" },
				response: {
					status: 400,
					body: exError("invalid_emoji", '"hello" is not an emoji or a reaction name.'),
				},
			},
		],
	},
	{
		id: "reactions.remove",
		method: "DELETE",
		path: "/comments/:commentId/reactions/:emoji",
		...REACTION_WRITE,
		summary: "Remove your reaction from a comment",
		description:
			"Removes your reaction with that emoji (or name); removing one you never added changes nothing and emits nothing. Returns the comment's reactions.",
		events: ["comment.reaction.removed"],
		examples: [
			{
				params: { commentId: EX_COMMENT.id, emoji: "eyes" },
				response: { status: 200, body: { ...EX_REACTIONS, reactions: EX_REACTIONS.reactions.slice(0, 1) } },
			},
		],
	},
	{
		id: "notifications.list",
		method: "GET",
		path: "/notifications",
		scope: "notifications:read",
		access: "filtered",
		summary: "List your notifications, newest first",
		description:
			"Your inbox: mentions, replies to your comments, comments on videos you uploaded, new versions of stacks you commented on, your comments being resolved, and QC failures on your uploads. Never your own actions (an API key acts as its user, so an agent's key doesn't notify you about itself). " +
			"Filter with unread=true and type; unreadCount is for a badge. A folder-limited key only sees notifications about videos inside its folders. Mark them read with POST /notifications/read; follow new ones live with the notification.created event (GET /events/stream?types=notification.created).",
		query: lazySchema(() =>
			z.object({
				unread: boolParam.optional().describe("true: unread only. false: read only. Omit for both."),
				type: enumListParam(NOTIFICATION_TYPES, "Only these types"),
				...pageQuery,
			}),
		),
		status: 200,
		response: notificationListSchema,
		events: [],
		errors: ["invalid_query", "invalid_cursor"],
		examples: [
			{
				query: { unread: true, limit: 20 },
				response: { status: 200, body: { data: [EX_NOTIFICATION], nextCursor: null, unreadCount: 1 } },
			},
		],
	},
	{
		id: "notifications.mark_read",
		method: "POST",
		path: "/notifications/read",
		scope: "notifications:write",
		access: "filtered",
		summary: "Mark notifications read (or unread)",
		description:
			"Marks the given ids, or all: true for every notification you can see, as read; read: false marks them unread. Ids that aren't yours or that your key can't see are skipped. Returns how many changed and the new unread count.",
		body: markReadBody,
		status: 200,
		response: markReadResultSchema,
		events: [],
		errors: ["invalid_body"],
		examples: [
			{
				body: { ids: [EX_NOTIFICATION.id] },
				response: { status: 200, body: { updated: 1, unreadCount: 0 } },
			},
			{
				title: "Everything",
				body: { all: true },
				response: { status: 200, body: { updated: 4, unreadCount: 0 } },
			},
		],
	},
	{
		id: "notifications.get_settings",
		method: "GET",
		path: "/me/notification-settings",
		scope: "notifications:read",
		access: "self",
		summary: "Get your notification settings",
		description:
			"Per notification type: inbox (record it at all) and desktop (show a system notification in the desktop app or browser), plus a desktop master switch. Defaults: everything on except desktop for comment_resolved.",
		status: 200,
		response: lazySchema(() => z.object({ settings: notificationSettingsSchema })),
		events: [],
		examples: [{ response: { status: 200, body: { settings: EX_SETTINGS } } }],
	},
	{
		id: "notifications.update_settings",
		method: "PATCH",
		path: "/me/notification-settings",
		scope: "notifications:write",
		access: "self",
		summary: "Change your notification settings",
		description:
			"Send only what changes: desktop (the master switch) and/or types.<type>.inbox / .desktop. Applies to notifications created from now on. Returns the full settings.",
		body: updateNotificationSettingsBody,
		status: 200,
		response: lazySchema(() => z.object({ settings: notificationSettingsSchema })),
		events: [],
		errors: ["invalid_body"],
		examples: [
			{
				body: { types: { new_version: { desktop: false } } },
				response: { status: 200, body: { settings: EX_SETTINGS } },
			},
		],
	},
] as const satisfies readonly Operation[];
