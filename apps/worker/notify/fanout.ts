// The notifications inbox is filled from the event log: emitEventFromEnv
// (apps/worker/events/emit.ts) hands every recorded event to notifyForEvent, so
// comments posted one by one, in bulk, over MCP or by agents, edits, resolves,
// processing and QC all go through one place. Each new notification is then
// recorded as its own `notification.created` event (visible only to its
// recipient), which the SSE stream, long-polls and webhooks deliver; the
// desktop app shows a system notification for those with `desktop: true`.
//
// Rules (NOTIFICATION_TYPES in shared/operations/social.ts):
//   comment.created  -> mention (each @mentioned member), else reply (the
//                       parent's author), else comment_on_upload (the video's
//                       uploader; top-level comments only)
//   comment.updated  -> mention, for members the edit newly mentions
//   comment.resolved -> comment_resolved (the comment's author)
//   video.ready      -> new_version (everyone who commented on another video
//                       of the stack; the actor is the uploader)
//   video.qc.completed with a "fail" badge -> qc_failed (the uploader)
// Never the actor: an API key acts as its user, so an agent's key never
// notifies its own user. Removed members get nothing. One notification per
// person per comment (dedupe key), so an edit doesn't notify twice. A type
// whose `inbox` setting is off is dropped; `desktop` follows the settings.
// Deletions clean up views, reactions, mentions and notifications.
import { and, eq, inArray, isNull, ne, type SQLWrapper } from "drizzle-orm";
import type { Comment, Video } from "#shared/contract.ts";
import {
	DEFAULT_TYPE_SETTINGS,
	NOTIFICATION_TYPES,
	type Notification,
	type NotificationSettings,
	type NotificationType,
} from "#shared/operations/social.ts";
import { formatDuration } from "#shared/timecode.ts";
import { chunk, runBatch } from "../api/access.ts";
import {
	hydrateVideos,
	loadKeyNames,
	loadUsersById,
	type QueryRows,
	shapeVideoPage,
	toUserSummary,
	toVideoSummary,
	videoHydrationQueries,
} from "../api/mappers.ts";
import type { Db, UserRow, VideoRow } from "../db/client.ts";
import { apiKeys } from "../db/schema/auth.ts";
import {
	commentMentions,
	commentReactions,
	type NotificationData,
	notificationSettings,
	notifications,
	videoViews,
} from "../db/schema/social.ts";
import { comments, teams, users, videos } from "../db/schema.ts";
import type { EmitEventFromEnvInput } from "../events/emit.ts";
import type { EventRow } from "../events/visibility.ts";
import { newId } from "../http.ts";
import { configuredOrigin } from "../mcp/site.ts";
import { storeMentions } from "./mentions.ts";

export type NotificationRow = typeof notifications.$inferSelect;
type Emit = (env: Env, db: Db, input: EmitEventFromEnvInput) => Promise<number | null>;

const EXCERPT_CHARS = 140;

// ---------------------------------------------------------------------------
// Settings

type SettingsRow = typeof notificationSettings.$inferSelect;

export function toSettings(row: SettingsRow | undefined): NotificationSettings {
	const types = Object.fromEntries(
		NOTIFICATION_TYPES.map((type) => [type, { ...DEFAULT_TYPE_SETTINGS[type], ...(row?.types[type] ?? {}) }]),
	) as NotificationSettings["types"];
	return { desktop: row?.desktop ?? true, types, updatedAt: row?.updatedAt ?? null };
}

async function loadSettings(db: Db, userIds: readonly string[]): Promise<Map<string, NotificationSettings>> {
	const rows = new Map<string, SettingsRow>();
	for (const part of chunk([...new Set(userIds)])) {
		for (const row of await db
			.select()
			.from(notificationSettings)
			.where(inArray(notificationSettings.userId, part))) {
			rows.set(row.userId, row);
		}
	}
	return new Map(userIds.map((id) => [id, toSettings(rows.get(id))]));
}

// ---------------------------------------------------------------------------
// Rendering

export function excerpt(text: string, max = EXCERPT_CHARS): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
}

type VideoLabel = Pick<VideoRow, "title" | "kind" | "versionNumber" | "variant">;

export function videoLabel(video: VideoLabel): string {
	const version = video.kind === "cut" ? ` v${video.versionNumber}` : "";
	return `${video.title}${version}${video.variant ? ` (${video.variant})` : ""}`;
}

/**
 * `web` is absolute when the deployment sets APP_ORIGIN; otherwise a path on
 * the web app (fan-out runs outside any request, so there is no origin to use).
 */
export function notificationLinks(
	appOrigin: string | null,
	teamSlug: string,
	videoId: string,
	timestampSeconds: number | null,
	commentId: string | null,
): NotificationData["links"] {
	const params = new URLSearchParams();
	if (timestampSeconds !== null) params.set("t", String(Math.round(timestampSeconds * 1000) / 1000));
	if (commentId) params.set("comment", commentId);
	const query = params.size > 0 ? `?${params}` : "";
	const id = encodeURIComponent(videoId);
	return {
		app: `kinema://video/${id}${query}`,
		web: `${appOrigin ?? ""}/t/${encodeURIComponent(teamSlug)}/v/${id}${query}`,
	};
}

type RenderInput = {
	type: NotificationType;
	actorName: string | null;
	video: VideoLabel;
	comment: Pick<Comment, "text" | "timestampSeconds"> | null;
	qcSummary?: string | null;
};

export function renderText(input: RenderInput): { title: string; body: string } {
	const who = input.actorName ?? "Someone";
	const label = videoLabel(input.video);
	const quote = input.comment
		? `${formatDuration(input.comment.timestampSeconds)} · ${excerpt(input.comment.text)}`
		: "";
	switch (input.type) {
		case "mention":
			return { title: `${who} mentioned you on ${label}`, body: quote };
		case "reply":
			return { title: `${who} replied to your comment on ${label}`, body: quote };
		case "comment_on_upload":
			return { title: `${who} commented on ${label}`, body: quote };
		case "comment_resolved":
			return { title: `${who} resolved your comment on ${label}`, body: quote };
		case "new_version":
			return input.video.variant
				? {
						title: `${who} added the ${input.video.variant} variant of ${input.video.title} v${input.video.versionNumber}`,
						body: "A new variant of a cut you commented on is ready to watch.",
					}
				: {
						title: `${who} uploaded ${label}`,
						body: "A new version of a cut you commented on is ready to watch.",
					};
		case "qc_failed":
			return {
				title: `QC failed on ${label}`,
				body: input.qcSummary ? excerpt(input.qcSummary) : "Open the video's QC report for details.",
			};
	}
}

// ---------------------------------------------------------------------------
// Rows -> the public shape

export async function toNotifications(db: Db, rows: readonly NotificationRow[]): Promise<Notification[]> {
	if (rows.length === 0) return [];
	const [actors, keyNames] = await Promise.all([
		loadUsersById(
			db,
			rows.flatMap((r) => (r.actorUserId ? [r.actorUserId] : [])),
		),
		loadKeyNames(
			db,
			rows.flatMap((r) => (r.actorKeyId ? [r.actorKeyId] : [])),
		),
	]);
	const videoRows: VideoRow[] = [];
	for (const part of chunk([...new Set(rows.flatMap((r) => (r.videoId ? [r.videoId] : [])))])) {
		videoRows.push(...(await db.select().from(videos).where(inArray(videos.id, part))));
	}
	const summaries = new Map((await hydrateVideos(db, videoRows)).map((v) => [v.id, toVideoSummary(v)]));
	return shapeNotifications(rows, actors, keyNames, summaries);
}

/**
 * toNotifications' reads for the notifications a subquery of ids selects (a
 * page), keyed by it so they go in the page's own batch: actors, key names,
 * videos and the videos' shaping. Shape with notificationsFromRows.
 */
export function notificationQueries(db: Db, ids: SQLWrapper) {
	const ofPage = (
		column: typeof notifications.actorUserId | typeof notifications.actorKeyId | typeof notifications.videoId,
	) => db.select({ value: column }).from(notifications).where(inArray(notifications.id, ids));
	return [
		db
			.select()
			.from(users)
			.where(inArray(users.id, ofPage(notifications.actorUserId))),
		db
			.select({ id: apiKeys.id, name: apiKeys.name })
			.from(apiKeys)
			.where(inArray(apiKeys.id, ofPage(notifications.actorKeyId))),
		db
			.select()
			.from(videos)
			.where(inArray(videos.id, ofPage(notifications.videoId))),
		...videoHydrationQueries(db, ofPage(notifications.videoId)),
	] as const;
}

/** toNotifications' result from notificationQueries' rows. Keeps order. */
export function notificationsFromRows(
	rows: readonly NotificationRow[],
	[actorRows, keyRows, videoRows, files, counts, uploaders]: QueryRows<
		ReturnType<typeof notificationQueries>
	>,
): Notification[] {
	const summaries = new Map(
		shapeVideoPage(videoRows, files, counts, uploaders).map((v) => [v.id, toVideoSummary(v)]),
	);
	return shapeNotifications(
		rows,
		new Map(actorRows.map((u) => [u.id, u])),
		new Map(keyRows.map((k) => [k.id, k.name ?? ""])),
		summaries,
	);
}

function shapeNotifications(
	rows: readonly NotificationRow[],
	actors: ReadonlyMap<string, UserRow>,
	keyNames: ReadonlyMap<string, string>,
	summaries: ReadonlyMap<string, ReturnType<typeof toVideoSummary>>,
): Notification[] {
	return rows.map((row) => {
		const actor = row.actorUserId ? actors.get(row.actorUserId) : undefined;
		return {
			id: row.id,
			type: (NOTIFICATION_TYPES as readonly string[]).includes(row.type)
				? (row.type as NotificationType)
				: "mention",
			title: row.data.title,
			body: row.data.body,
			createdAt: row.createdAt,
			readAt: row.readAt,
			actor: actor
				? {
						user: toUserSummary(actor),
						keyId: row.actorKeyId,
						keyName: row.actorKeyId ? (keyNames.get(row.actorKeyId) ?? null) : null,
					}
				: null,
			folderId: row.projectId,
			videoId: row.videoId,
			commentId: row.commentId,
			timestampSeconds: row.data.timestampSeconds,
			video: (row.videoId && summaries.get(row.videoId)) || null,
			links: row.data.links,
			desktop: row.data.desktop,
			eventId: row.eventId,
		};
	});
}

// ---------------------------------------------------------------------------
// Fan-out

type Candidate = { userId: string; type: NotificationType; dedupeKey: string };

type Context = {
	env: Env;
	db: Db;
	event: EventRow;
	emit: Emit;
};

/** Called by emitEventFromEnv for every recorded event. Never throws. */
export async function notifyForEvent(env: Env, db: Db, event: EventRow, emit: Emit): Promise<void> {
	if (event.type.startsWith("notification.")) return;
	try {
		await handleEvent({ env, db, event, emit });
	} catch (error) {
		console.error("notify: fan-out failed", event.id, event.type, error);
	}
}

async function handleEvent(ctx: Context): Promise<void> {
	const { event, db } = ctx;
	const data = event.data;
	switch (event.type) {
		case "comment.created":
			return onCommentCreated(ctx, data.comment as Comment | undefined);
		case "comment.updated":
			return onCommentEdited(ctx, data.comment as Comment | undefined, data.previous as Comment | undefined);
		case "comment.resolved": {
			const comment = data.comment as Comment | undefined;
			if (!comment) return;
			return deliver(ctx, comment.videoId, comment, [
				{ userId: comment.author.id, type: "comment_resolved", dedupeKey: `resolved:${comment.id}` },
			]);
		}
		case "comment.deleted":
			return cleanUp(db, [], stringList(data.commentIds));
		case "video.deleted":
			return cleanUp(db, stringList(data.videoIds), stringList(data.commentIds));
		case "folder.deleted": {
			const previous = data.previous as { videoIds?: unknown } | undefined;
			return cleanUp(db, stringList(previous?.videoIds), []);
		}
		case "video.ready":
			return onVideoReady(ctx, data.video as Video | undefined);
		case "video.qc.completed":
			return onQcCompleted(ctx, data);
		default:
			return;
	}
}

function stringList(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

async function onCommentCreated(ctx: Context, comment: Comment | undefined): Promise<void> {
	if (!comment) return;
	await storeMentions(ctx.db, comment);
	const video = await ctx.db.select().from(videos).where(eq(videos.id, comment.videoId)).get();
	if (!video) return;
	const dedupeKey = `comment:${comment.id}`;
	const candidates: Candidate[] = comment.mentions.map((user) => ({
		userId: user.id,
		type: "mention" as const,
		dedupeKey,
	}));
	if (comment.parentId) {
		const parent = await ctx.db
			.select({ authorId: comments.authorId })
			.from(comments)
			.where(eq(comments.id, comment.parentId))
			.get();
		if (parent) candidates.push({ userId: parent.authorId, type: "reply", dedupeKey });
	} else {
		candidates.push({ userId: video.uploadedById, type: "comment_on_upload", dedupeKey });
	}
	await deliver(ctx, video.id, comment, candidates, video);
}

async function onCommentEdited(
	ctx: Context,
	comment: Comment | undefined,
	previous: Comment | undefined,
): Promise<void> {
	if (!comment || comment.text === previous?.text) return;
	await storeMentions(ctx.db, comment);
	const before = new Set((previous?.mentions ?? []).map((u) => u.id));
	const added = comment.mentions.filter((u) => !before.has(u.id));
	await deliver(
		ctx,
		comment.videoId,
		comment,
		added.map((user) => ({ userId: user.id, type: "mention", dedupeKey: `comment:${comment.id}` })),
	);
}

async function onVideoReady(ctx: Context, video: Video | undefined): Promise<void> {
	if (!video) return;
	const commenters = await ctx.db
		.selectDistinct({ authorId: comments.authorId })
		.from(comments)
		.innerJoin(videos, eq(videos.id, comments.videoId))
		.where(and(eq(videos.versionStackId, video.stackId), ne(videos.id, video.id)));
	await deliver(
		ctx,
		video.id,
		null,
		commenters.map((row) => ({
			userId: row.authorId,
			type: "new_version",
			dedupeKey: `new_version:${video.id}`,
		})),
		undefined,
		{ userId: video.uploadedBy.id, keyId: null },
	);
}

/**
 * The verdict of a video.qc.completed event (shared/operations/qc.ts): the
 * report's badge `summary: "fail"` (at the top, or under report/qc/result),
 * or `passed: false`. A QC run that errored (run status "failed") is not a
 * failed check. The text names the failing checks, else a `message`.
 */
export function qcFailure(data: Record<string, unknown>): { failed: boolean; summary: string | null } {
	const isObject = (v: unknown): v is Record<string, unknown> =>
		!!v && typeof v === "object" && !Array.isArray(v);
	const nested = [data, data.report, data.qc, data.result].filter(isObject);
	const failed = nested.some((o) => o.summary === "fail" || o.status === "fail" || o.passed === false);
	const failing = nested
		.flatMap((o) => (Array.isArray(o.checks) ? o.checks : []))
		.filter((check): check is Record<string, unknown> => isObject(check) && check.status === "fail")
		.map((check) => [check.label, check.summary].filter((v) => typeof v === "string").join(": "))
		.filter((text) => text.length > 0);
	const message = nested.map((o) => o.message).find((v): v is string => typeof v === "string");
	return { failed, summary: failing.length > 0 ? failing.join("; ") : (message ?? null) };
}

async function onQcCompleted(ctx: Context, data: Record<string, unknown>): Promise<void> {
	const { failed, summary } = qcFailure(data);
	const videoId = ctx.event.videoId;
	if (!failed || !videoId) return;
	const video = await ctx.db.select().from(videos).where(eq(videos.id, videoId)).get();
	if (!video) return;
	await deliver(
		ctx,
		video.id,
		null,
		[{ userId: video.uploadedById, type: "qc_failed", dedupeKey: `qc:${ctx.event.id}` }],
		video,
		null,
		summary,
	);
}

/**
 * Filters candidates (no actor, current members, one per person: the first
 * candidate wins, so mention beats reply beats comment_on_upload), applies
 * settings, inserts, and records a notification.created event for each.
 */
async function deliver(
	ctx: Context,
	videoId: string,
	comment: Comment | null,
	candidates: readonly Candidate[],
	videoRow?: VideoRow,
	actorOverride?: { userId: string; keyId: string | null } | null,
	qcSummary: string | null = null,
): Promise<void> {
	const { db, event } = ctx;
	const actor =
		actorOverride === undefined
			? event.actorUserId
				? { userId: event.actorUserId, keyId: event.actorKeyId }
				: null
			: actorOverride;
	const perUser = new Map<string, Candidate>();
	for (const candidate of candidates) {
		if (candidate.userId === actor?.userId || perUser.has(candidate.userId)) continue;
		perUser.set(candidate.userId, candidate);
	}
	if (perUser.size === 0) return;
	const current = new Set<string>();
	for (const part of chunk([...perUser.keys()])) {
		for (const row of await db
			.select({ id: users.id })
			.from(users)
			.where(and(inArray(users.id, part), isNull(users.removedAt)))) {
			current.add(row.id);
		}
	}
	const recipients = [...perUser.values()].filter((c) => current.has(c.userId));
	if (recipients.length === 0) return;

	const video = videoRow ?? (await db.select().from(videos).where(eq(videos.id, videoId)).get());
	if (!video) return;
	const team = await db.select({ slug: teams.slug }).from(teams).where(eq(teams.id, event.teamId)).get();
	const actorRow = actor ? (await loadUsersById(db, [actor.userId])).get(actor.userId) : undefined;
	const keyName = actor?.keyId ? ((await loadKeyNames(db, [actor.keyId])).get(actor.keyId) ?? null) : null;
	const actorName = actorRow ? (keyName ? `${actorRow.name} via ${keyName}` : actorRow.name) : null;
	const settings = await loadSettings(
		db,
		recipients.map((r) => r.userId),
	);
	const now = Date.now();
	const timestampSeconds = comment?.timestampSeconds ?? null;
	const links = notificationLinks(
		configuredOrigin(ctx.env.APP_ORIGIN),
		team?.slug ?? "",
		video.id,
		timestampSeconds,
		comment?.id ?? null,
	);

	const rows: NotificationRow[] = [];
	for (const recipient of recipients) {
		const prefs = settings.get(recipient.userId);
		const typePrefs = prefs?.types[recipient.type] ?? DEFAULT_TYPE_SETTINGS[recipient.type];
		if (!typePrefs.inbox) continue;
		const text = renderText({ type: recipient.type, actorName, video, comment, qcSummary });
		rows.push({
			id: newId(),
			userId: recipient.userId,
			type: recipient.type,
			dedupeKey: recipient.dedupeKey,
			teamId: event.teamId,
			projectId: video.projectId,
			videoId: video.id,
			commentId: comment?.id ?? null,
			actorUserId: actor?.userId ?? null,
			actorKeyId: actor?.keyId ?? null,
			eventId: event.id,
			data: { ...text, timestampSeconds, links, desktop: (prefs?.desktop ?? true) && typePrefs.desktop },
			createdAt: now,
			readAt: null,
		});
	}
	const inserted: NotificationRow[] = [];
	for (const row of rows) {
		const [created] = await db.insert(notifications).values(row).onConflictDoNothing().returning();
		if (created) inserted.push(created);
	}
	if (inserted.length === 0) return;
	const shaped = await toNotifications(db, inserted);
	for (const notification of shaped) {
		const row = inserted.find((r) => r.id === notification.id);
		if (!row) continue;
		await ctx.emit(ctx.env, db, {
			type: "notification.created",
			teamId: event.teamId,
			folderId: row.projectId,
			videoId: row.videoId,
			commentId: row.commentId,
			actor: actor ? { userId: actor.userId, keyId: actor.keyId } : null,
			data: { notification, recipientId: row.userId },
		});
	}
}

async function cleanUp(db: Db, videoIds: readonly string[], commentIds: readonly string[]): Promise<void> {
	const statements = [
		...chunk([...new Set(commentIds)]).flatMap((part) => [
			db.delete(commentMentions).where(inArray(commentMentions.commentId, part)),
			db.delete(commentReactions).where(inArray(commentReactions.commentId, part)),
			db.delete(notifications).where(inArray(notifications.commentId, part)),
		]),
		...chunk([...new Set(videoIds)]).flatMap((part) => [
			db.delete(videoViews).where(inArray(videoViews.videoId, part)),
			db.delete(notifications).where(inArray(notifications.videoId, part)),
		]),
	];
	await runBatch(db, statements);
}
