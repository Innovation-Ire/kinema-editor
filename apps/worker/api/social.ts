// Seen-by (views), reactions on comments, the notifications inbox and
// notification settings. Registry entries: shared/operations/social.ts.
// The inbox is filled by apps/worker/notify/fanout.ts from the event log.
import { and, asc, count, desc, eq, inArray, isNotNull, isNull, type SQL, sql } from "drizzle-orm";
import { type Context, Hono } from "hono";
import type { ListResponse, UserSummary } from "#shared/contract.ts";
import {
	type CommentReactions,
	DEFAULT_TYPE_SETTINGS,
	MAX_REACTION_KINDS,
	markReadBody,
	NOTIFICATION_TYPES,
	type NotificationList,
	type NotificationSettings,
	type NotificationType,
	recordViewBody,
	updateNotificationSettingsBody,
	type VIEW_MEMBER_FILTERS,
	type VideoView,
} from "#shared/operations/social.ts";
import { splitList } from "#shared/query.ts";
import type { Db, UserRow, VideoRow } from "../db/client.ts";
import { commentReactions, notificationSettings, notifications, videoViews } from "../db/schema/social.ts";
import { comments, videos } from "../db/schema.ts";
import { emitEvent } from "../events/emit.ts";
import { type AppEnv, apiError, type Principal } from "../http.ts";
import { notificationQueries, notificationsFromRows, toSettings } from "../notify/fanout.ts";
import { loadMembers } from "../notify/mentions.ts";
import { loadReactions, normalizeEmoji, reactionRowsQuery, reactionsFromRows } from "../notify/reactions.ts";
import { mergeHeartbeat, type Range } from "../notify/views.ts";
import { signalVideo } from "../rooms/signal.ts";
import { afterResponse, chunk, getCommentOr404, getVideoOr404, parseBody } from "./access.ts";
import { cursorOffset, offsetPage, operationQuery, parseQuery } from "./conventions.ts";
import { videoVisibilityConditions } from "./key-scope.ts";
import { folderTeamId } from "./video-store.ts";

export const socialRoutes = new Hono<AppEnv>();

// ---------------------------------------------------------------------------
// Views

type ViewRow = typeof videoViews.$inferSelect;

function summaryOf(row: UserRow): UserSummary {
	return { id: row.id, name: row.name, email: row.email, avatarUrl: row.avatarUrl };
}

function toView(
	video: Pick<VideoRow, "id" | "durationSeconds">,
	user: UserSummary,
	row: ViewRow | null,
): VideoView {
	const duration = video.durationSeconds !== null && video.durationSeconds > 0 ? video.durationSeconds : null;
	const watched = row?.watchedSeconds ?? 0;
	return {
		videoId: video.id,
		user,
		watchedSeconds: watched,
		percentWatched: duration !== null ? Math.min(1, watched / duration) : row ? null : 0,
		watchedRanges: (row?.ranges ?? []).map(([start, end]) => ({ start, end })),
		lastPositionSeconds: row?.lastPositionSeconds ?? null,
		completed: row?.completed ?? false,
		firstSeenAt: row?.firstSeenAt ?? null,
		lastSeenAt: row?.lastSeenAt ?? null,
	};
}

socialRoutes.post("/videos/:videoId/views", async (c) => {
	const { db, user, principal } = c.var;
	const video = await getVideoOr404(db, c.req.param("videoId"));
	const body = await parseBody(c, recordViewBody);
	const existing =
		(await db
			.select()
			.from(videoViews)
			.where(and(eq(videoViews.videoId, video.id), eq(videoViews.userId, user.id)))
			.get()) ?? null;
	const now = Date.now();
	const merged = mergeHeartbeat(existing, body, video.durationSeconds, now);
	let row = existing;
	if (merged.write) {
		const values = {
			ranges: merged.ranges as Range[],
			watchedSeconds: merged.watchedSeconds,
			lastPositionSeconds: merged.lastPositionSeconds,
			completed: merged.completed,
			lastSeenAt: now,
			lastKeyId: principal.key?.id ?? null,
		};
		row =
			(await db
				.insert(videoViews)
				.values({ videoId: video.id, userId: user.id, firstSeenAt: now, ...values })
				.onConflictDoUpdate({ target: [videoViews.videoId, videoViews.userId], set: values })
				.returning()
				.get()) ?? null;
	}
	return c.json({ view: toView(video, summaryOf(user), row), recorded: merged.write });
});

socialRoutes.get("/videos/:videoId/views", async (c) => {
	const { db } = c.var;
	const videoId = c.req.param("videoId");
	const query = parseQuery(c, operationQuery("views.list")) as {
		members: (typeof VIEW_MEMBER_FILTERS)[number];
		limit: number;
		cursor?: string;
	};
	const offset = cursorOffset(query.cursor);
	// The video (404), the members and the views in one batch.
	const [[video], members, rows] = await db.batch([
		db.select().from(videos).where(eq(videos.id, videoId)).limit(1),
		loadMembers(db),
		db.select().from(videoViews).where(eq(videoViews.videoId, videoId)),
	]);
	if (!video) apiError(404, "not_found", "Video not found.");
	const byUser = new Map(rows.map((row) => [row.userId, row]));
	const watched = members
		.filter((m) => byUser.has(m.id))
		.sort((a, b) => (byUser.get(b.id)?.lastSeenAt ?? 0) - (byUser.get(a.id)?.lastSeenAt ?? 0));
	const unseen = members
		.filter((m) => !byUser.has(m.id))
		.sort((a, b) => a.name.localeCompare(b.name) || a.email.localeCompare(b.email));
	const people =
		query.members === "viewers"
			? watched
			: query.members === "unseen"
				? unseen
				: query.members === "unfinished"
					? [...watched.filter((m) => !byUser.get(m.id)?.completed), ...unseen]
					: [...watched, ...unseen];
	const views = people
		.slice(offset, offset + query.limit + 1)
		.map((m) => toView(video, summaryOf(m), byUser.get(m.id) ?? null));
	return c.json<ListResponse<VideoView>>(offsetPage(views, query.limit, offset));
});

// ---------------------------------------------------------------------------
// Reactions

async function commentReactionsFor(db: Db, commentId: string, viewerId: string): Promise<CommentReactions> {
	return (await loadReactions(db, [commentId], viewerId)).get(commentId) ?? { commentId, reactions: [] };
}

function emojiParam(raw: string): string {
	const emoji = normalizeEmoji(raw);
	if (!emoji) apiError(400, "invalid_emoji", `"${raw.slice(0, 40)}" is not an emoji or a reaction name.`);
	return emoji;
}

socialRoutes.get("/videos/:videoId/reactions", async (c) => {
	const { db, user } = c.var;
	const videoId = c.req.param("videoId");
	// The video (404), its comments' order and their reactions in one batch.
	const [[video], idRows, reactionRows] = await db.batch([
		db.select({ id: videos.id }).from(videos).where(eq(videos.id, videoId)).limit(1),
		db
			.select({ id: comments.id })
			.from(comments)
			.where(eq(comments.videoId, videoId))
			.orderBy(asc(comments.timestampSeconds), asc(comments.createdAt)),
		reactionRowsQuery(
			db,
			sql`${commentReactions.commentId} in (select ${comments.id} from ${comments} where ${comments.videoId} = ${videoId})`,
		),
	]);
	if (!video) apiError(404, "not_found", "Video not found.");
	const ids = idRows.map((r) => r.id);
	const byComment = reactionsFromRows(reactionRows, user.id);
	const data = ids.flatMap((id) => {
		const entry = byComment.get(id);
		return entry ? [entry] : [];
	});
	return c.json<ListResponse<CommentReactions>>({ data, nextCursor: null });
});

async function reactionChanged(
	c: Context<AppEnv>,
	videoId: string,
	type: "comment.reaction.added" | "comment.reaction.removed",
	commentId: string,
	emoji: string,
	reactions: CommentReactions,
): Promise<void> {
	const { db } = c.var;
	const video = await getVideoOr404(db, videoId);
	afterResponse(c, signalVideo(c.env, video.id, { type: "comments.changed", videoId: video.id }));
	const teamId = await folderTeamId(db, video.projectId);
	if (!teamId) return;
	const count = reactions.reactions.find((r) => r.emoji === emoji)?.count ?? 0;
	emitEvent(c, {
		type,
		teamId,
		folderId: video.projectId,
		videoId: video.id,
		commentId,
		data: { commentId, emoji, count },
	});
}

socialRoutes.post("/comments/:commentId/reactions/:emoji", async (c) => {
	const { db, user } = c.var;
	const comment = await getCommentOr404(db, c.req.param("commentId"));
	const emoji = emojiParam(c.req.param("emoji"));
	const kinds = await db
		.selectDistinct({ emoji: commentReactions.emoji })
		.from(commentReactions)
		.where(eq(commentReactions.commentId, comment.id));
	if (kinds.length >= MAX_REACTION_KINDS && !kinds.some((k) => k.emoji === emoji)) {
		apiError(400, "invalid_emoji", `A comment holds at most ${MAX_REACTION_KINDS} different reactions.`, {
			hint: "React with one of the emoji already on the comment.",
		});
	}
	const added = await db
		.insert(commentReactions)
		.values({ commentId: comment.id, userId: user.id, emoji, createdAt: Date.now() })
		.onConflictDoNothing()
		.returning();
	const reactions = await commentReactionsFor(db, comment.id, user.id);
	if (added.length > 0) {
		await reactionChanged(c, comment.videoId, "comment.reaction.added", comment.id, emoji, reactions);
	}
	return c.json<CommentReactions>(reactions);
});

socialRoutes.delete("/comments/:commentId/reactions/:emoji", async (c) => {
	const { db, user } = c.var;
	const comment = await getCommentOr404(db, c.req.param("commentId"));
	const emoji = emojiParam(c.req.param("emoji"));
	const removed = await db
		.delete(commentReactions)
		.where(
			and(
				eq(commentReactions.commentId, comment.id),
				eq(commentReactions.userId, user.id),
				eq(commentReactions.emoji, emoji),
			),
		)
		.returning();
	const reactions = await commentReactionsFor(db, comment.id, user.id);
	if (removed.length > 0) {
		await reactionChanged(c, comment.videoId, "comment.reaction.removed", comment.id, emoji, reactions);
	}
	return c.json<CommentReactions>(reactions);
});

// ---------------------------------------------------------------------------
// Notifications

/** The caller's notifications that their key can see (through the video's folder and kind). */
function inboxConditions(principal: Principal): SQL[] {
	const conditions: SQL[] = [eq(notifications.userId, principal.user.id)];
	const visible = videoVisibilityConditions(principal);
	if (visible.length > 0) {
		conditions.push(
			sql`${notifications.videoId} in (select ${videos.id} from ${videos} where ${and(...visible)})`,
		);
	}
	return conditions;
}

function unreadCountQuery(db: Db, principal: Principal) {
	return db
		.select({ n: count() })
		.from(notifications)
		.where(and(...inboxConditions(principal), isNull(notifications.readAt)));
}

async function unreadCount(db: Db, principal: Principal): Promise<number> {
	const [row] = await unreadCountQuery(db, principal);
	return Number(row?.n ?? 0);
}

socialRoutes.get("/notifications", async (c) => {
	const { db, principal } = c.var;
	const query = parseQuery(c, operationQuery("notifications.list")) as {
		unread?: boolean;
		type?: string;
		limit: number;
		cursor?: string;
	};
	const offset = cursorOffset(query.cursor);
	const conditions = inboxConditions(principal);
	if (query.unread === true) conditions.push(isNull(notifications.readAt));
	if (query.unread === false) conditions.push(isNotNull(notifications.readAt));
	const types = splitList(query.type);
	const unknown = types.find((t) => !(NOTIFICATION_TYPES as readonly string[]).includes(t));
	if (unknown) {
		apiError(
			400,
			"invalid_query",
			`type: unknown notification type "${unknown}". Use: ${NOTIFICATION_TYPES.join(", ")}.`,
		);
	}
	if (types.length > 0) conditions.push(inArray(notifications.type, types));
	// Notifications about videos that are gone are left out (their rows are cleaned up on delete).
	conditions.push(sql`exists (select 1 from ${videos} where ${videos.id} = ${notifications.videoId})`);
	// The page, its shaping (keyed by the page as a subquery) and the unread
	// count in one batch.
	const where = and(...conditions);
	const order = [desc(notifications.createdAt), desc(notifications.id)];
	const [rows, unread, ...loaded] = await db.batch([
		db
			.select()
			.from(notifications)
			.where(where)
			.orderBy(...order)
			.limit(query.limit + 1)
			.offset(offset),
		unreadCountQuery(db, principal),
		...notificationQueries(
			db,
			db
				.select({ id: notifications.id })
				.from(notifications)
				.where(where)
				.orderBy(...order)
				.limit(query.limit)
				.offset(offset),
		),
	]);
	const page = offsetPage(rows, query.limit, offset);
	return c.json<NotificationList>({
		data: notificationsFromRows(page.data, loaded),
		nextCursor: page.nextCursor,
		unreadCount: Number(unread[0]?.n ?? 0),
	});
});

socialRoutes.post("/notifications/read", async (c) => {
	const { db, principal } = c.var;
	const body = await parseBody(c, markReadBody);
	const read = body.read;
	const base = [
		...inboxConditions(principal),
		read ? isNull(notifications.readAt) : isNotNull(notifications.readAt),
	];
	const set = { readAt: read ? Date.now() : null };
	let updated = 0;
	if (body.ids) {
		for (const part of chunk([...new Set(body.ids)])) {
			const changed = await db
				.update(notifications)
				.set(set)
				.where(and(...base, inArray(notifications.id, part)))
				.returning({ id: notifications.id });
			updated += changed.length;
		}
	} else {
		const changed = await db
			.update(notifications)
			.set(set)
			.where(and(...base))
			.returning({ id: notifications.id });
		updated = changed.length;
	}
	return c.json({ updated, unreadCount: await unreadCount(db, principal) });
});

socialRoutes.get("/me/notification-settings", async (c) => {
	const { db, user } = c.var;
	const row = await db
		.select()
		.from(notificationSettings)
		.where(eq(notificationSettings.userId, user.id))
		.get();
	return c.json<{ settings: NotificationSettings }>({ settings: toSettings(row) });
});

socialRoutes.patch("/me/notification-settings", async (c) => {
	const { db, user } = c.var;
	const body = await parseBody(c, updateNotificationSettingsBody);
	const current = await db
		.select()
		.from(notificationSettings)
		.where(eq(notificationSettings.userId, user.id))
		.get();
	const types: Record<string, { inbox?: boolean; desktop?: boolean }> = { ...(current?.types ?? {}) };
	for (const [type, change] of Object.entries(body.types ?? {})) {
		if (!change || !(type in DEFAULT_TYPE_SETTINGS)) continue;
		types[type as NotificationType] = { ...types[type], ...change };
	}
	const values = { desktop: body.desktop ?? current?.desktop ?? true, types, updatedAt: Date.now() };
	const row = await db
		.insert(notificationSettings)
		.values({ userId: user.id, ...values })
		.onConflictDoUpdate({ target: notificationSettings.userId, set: values })
		.returning()
		.get();
	return c.json<{ settings: NotificationSettings }>({ settings: toSettings(row) });
});

/**
 * For the core's GET /videos: `unseenBy=me` (or a user id) as one condition on
 * `videos` rows (videos with no view by that user). Not wired into GET /videos yet.
 */
export function unseenByCondition(userId: string): SQL {
	return sql`not exists (select 1 from ${videoViews} where ${videoViews.videoId} = ${videos.id} and ${videoViews.userId} = ${userId})`;
}
