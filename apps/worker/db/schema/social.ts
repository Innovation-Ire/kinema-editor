// D1 tables for seen-by, reactions, mentions and the notifications inbox
// (migration 0008_social.sql). Routes: apps/worker/api/social.ts; the event hook
// that fills the inbox: apps/worker/notify/fanout.ts.

import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

/** One row per user per video: what they have watched, merged from heartbeats. */
export const videoViews = sqliteTable(
	"video_views",
	{
		videoId: text("video_id").notNull(),
		userId: text("user_id").notNull(),
		/** Watched spans in seconds, sorted and merged: [[start, end], ...]. */
		ranges: text("ranges", { mode: "json" }).$type<[number, number][]>().notNull(),
		watchedSeconds: real("watched_seconds").notNull().default(0),
		lastPositionSeconds: real("last_position_seconds").notNull().default(0),
		/** Sticky: set by `completed: true` or by watching 95% of the video. */
		completed: integer("completed", { mode: "boolean" }).notNull().default(false),
		firstSeenAt: integer("first_seen_at").notNull(),
		/** The last heartbeat that was written (throttled heartbeats don't move it). */
		lastSeenAt: integer("last_seen_at").notNull(),
		/** The API key of the last write, if any (an agent marking a video reviewed). */
		lastKeyId: text("last_key_id"),
	},
	(t) => [
		primaryKey({ columns: [t.videoId, t.userId] }),
		index("video_views_user_idx").on(t.userId, t.lastSeenAt),
	],
);

export const commentReactions = sqliteTable(
	"comment_reactions",
	{
		commentId: text("comment_id").notNull(),
		userId: text("user_id").notNull(),
		emoji: text("emoji").notNull(),
		createdAt: integer("created_at").notNull(),
	},
	(t) => [primaryKey({ columns: [t.commentId, t.userId, t.emoji] })],
);

/**
 * Users a comment mentions, resolved when the comment was posted or edited.
 * `textAt` is the comment's editedAt (else createdAt) at resolution: rows for
 * an older text are ignored, and the text is resolved again.
 */
export const commentMentions = sqliteTable(
	"comment_mentions",
	{
		commentId: text("comment_id").notNull(),
		userId: text("user_id").notNull(),
		/** Order of first appearance in the text. */
		position: integer("position").notNull(),
		textAt: integer("text_at").notNull(),
		createdAt: integer("created_at").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.commentId, t.userId] }),
		index("comment_mentions_user_idx").on(t.userId, t.createdAt),
	],
);

/** Rendered when created; the inbox hydrates actor and video live. */
export type NotificationData = {
	title: string;
	body: string;
	timestampSeconds: number | null;
	links: { app: string; web: string };
	desktop: boolean;
};

export const notifications = sqliteTable(
	"notifications",
	{
		id: text("id").primaryKey(),
		/** The recipient. */
		userId: text("user_id").notNull(),
		type: text("type").notNull(),
		/** One notification per (recipient, dedupe key): "mention:<commentId>", "new_version:<videoId>", ... */
		dedupeKey: text("dedupe_key").notNull(),
		teamId: text("team_id").notNull(),
		projectId: text("project_id"),
		videoId: text("video_id"),
		commentId: text("comment_id"),
		actorUserId: text("actor_user_id"),
		actorKeyId: text("actor_key_id"),
		/** The event that caused it. */
		eventId: integer("event_id"),
		data: text("data", { mode: "json" }).$type<NotificationData>().notNull(),
		createdAt: integer("created_at").notNull(),
		readAt: integer("read_at"),
	},
	(t) => [
		uniqueIndex("notifications_dedupe_idx").on(t.userId, t.dedupeKey),
		index("notifications_user_idx").on(t.userId, t.createdAt),
		index("notifications_comment_idx").on(t.commentId),
	],
);

/** Per-user overrides of the default notification settings (JSON, by type). */
export const notificationSettings = sqliteTable("notification_settings", {
	userId: text("user_id").primaryKey(),
	desktop: integer("desktop", { mode: "boolean" }).notNull().default(true),
	types: text("types", { mode: "json" })
		.$type<Record<string, { inbox?: boolean; desktop?: boolean }>>()
		.notNull(),
	updatedAt: integer("updated_at").notNull(),
});
