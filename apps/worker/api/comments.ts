// Comments: a team-wide list with filters, create (moments, ranges,
// timecodes, drawings), read, edit/resolve, delete with every reply, and a
// bulk endpoint that validates every item before it writes anything.
// Registry entries: shared/operations/comments.ts.
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, type SQL, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { Context } from "hono";
import { Hono } from "hono";
import type { z } from "zod";
import {
	type BulkCommentsResult,
	bulkCommentsBody,
	type Comment,
	type CommentExpanded,
	createCommentBody,
	type DeleteResult,
	type ListResponse,
	updateCommentBody,
	type VideoSummary,
} from "#shared/contract.ts";
import { needsFrameRate, parseTimecode, timecodeProblem } from "#shared/timecode.ts";
import type { CommentRow, Db, UserRow, VideoRow } from "../db/client.ts";
import { comments, users, videos } from "../db/schema.ts";
import { aliased, Wave } from "../db/wave.ts";
import { type EmitEventInput, emitEvent } from "../events/emit.ts";
import { type AppEnv, apiError, newId } from "../http.ts";
import { signalTeam, signalVideo } from "../rooms/signal.ts";
import {
	afterResponse,
	canEditComment,
	canResolveComment,
	chunk,
	getCommentOr404,
	getVideoOr404,
	parseBody,
	requireComment,
	runBatch,
} from "./access.ts";
import {
	linkAttachmentStatements,
	loadAttachmentRows,
	purgeCommentAttachments,
	requireAttachable,
} from "./attachment-store.ts";
import {
	checkIfMatch,
	cursorOffset,
	etagOf,
	inline,
	isDryRun,
	offsetPage,
	operationQuery,
	parseExpand,
	parseQuery,
	setEtag,
} from "./conventions.ts";
import { folderSubtreeSql, likePattern } from "./folder-scope.ts";
import { videoVisibilityConditions } from "./key-scope.ts";
import {
	type CommentHydrationRows,
	commentHydrationQueries,
	hydrateComments,
	hydrateLoadedComments,
	hydrateVideos,
	type QueryRows,
	shapeVideoPage,
	toVideoSummary,
	videoHydrationQueries,
} from "./mappers.ts";
import { folderTeamId, videoTeamId } from "./video-store.ts";

export const commentsRoutes = new Hono<AppEnv>();

const COMMENT_EXPANDS = ["replies", "video"] as const;
type CommentExpand = (typeof COMMENT_EXPANDS)[number];
/** Replies inlined by GET /comments/:id?expand=replies. */
const GET_REPLIES_CAP = 200;
/** Replies inlined per top-level comment by GET /comments?expand=replies. */
const LIST_REPLIES_CAP = 50;
/** A comments insert binds 14 parameters a row; D1 allows 100 per statement. */
const INSERT_ROWS_PER_STATEMENT = 6;

type CreateBody = z.output<typeof createCommentBody>;

type ListQuery = {
	video?: string;
	stack?: string;
	folder?: string;
	ancestor?: string;
	status?: "open" | "resolved";
	author?: string;
	mentions?: string;
	after?: number;
	q?: string;
	topLevel?: boolean;
	sort: "-created" | "created" | "time";
	expand?: string;
	limit: number;
	cursor?: string;
};

// ---------------------------------------------------------------------------
// Helpers

/** Case-insensitive (ASCII) substring match on the comment text. */
function textContains(needle: string): SQL {
	return sql`${comments.text} like ${likePattern(needle)} escape '\\'`;
}

/**
 * Comments under `rootIds` at any depth, oldest first. A root is included only
 * when it sits under another root (bulk deletes use that to find nested ones).
 */
async function loadDescendants(db: Db, rootIds: readonly string[]): Promise<CommentRow[]> {
	if (rootIds.length === 0) return [];
	const roots = new Set(rootIds);
	return db
		.select()
		.from(comments)
		.where(
			sql`${comments.id} in (${descendantIdsOf(sql`select value from json_each(${JSON.stringify([...roots])})`)})`,
		)
		.orderBy(asc(comments.createdAt), asc(comments.id));
}

/**
 * loadDescendants for roots given as a subquery of comment ids, so the
 * replies of a page can load in the same round trip as the page itself.
 */
function loadDescendantsOf(db: Db, rootIds: SQL) {
	return db
		.select()
		.from(comments)
		.where(sql`${comments.id} in (${descendantIdsOf(rootIds)})`)
		.orderBy(asc(comments.createdAt), asc(comments.id));
}

/** Ids of every comment under `rootIds` (a subquery), at any depth. */
function descendantIdsOf(rootIds: SQL): SQL {
	return sql`with recursive sub(id) as (
		select id from comments where parent_id in (${rootIds})
		union
		select c.id from comments c join sub on c.parent_id = sub.id
	) select id from sub`;
}

type PageHydration = {
	comments: CommentHydrationRows;
	videos: QueryRows<ReturnType<typeof videoHydrationQueries>> | null;
};

/**
 * Adds everything shapeComments needs for a page to the page's own wave, as
 * queries keyed by a subquery of the page's comment ids: the hydration of
 * the page and its replies, and (expand=video) the videos'. The getter is
 * valid once the wave ran.
 */
function pageHydrationIn(
	wave: Wave,
	db: Db,
	ids: SQL,
	expand: ReadonlySet<CommentExpand>,
): () => PageHydration {
	const hydration = wave.addAll(commentHydrationQueries(db, ids));
	const videoRows = expand.has("video")
		? wave.addAll(
				videoHydrationQueries(
					db,
					db.select({ id: comments.videoId }).from(comments).where(sql`${comments.id} in (${ids})`),
				),
			)
		: null;
	return () => ({ comments: hydration(), videos: videoRows ? videoRows() : null });
}

/** comments ⟕ videos rows, aliased so the join can go in a batch (apps/worker/db/wave.ts). */
const COMMENT_WITH_VIDEO = { comments: aliased(comments, "c_"), videos: aliased(videos, "v_") };

/** Descendant rows grouped under the root each hangs from (order kept). */
function groupUnderRoots(rootIds: readonly string[], rows: readonly CommentRow[]): Map<string, CommentRow[]> {
	const roots = new Set(rootIds);
	const parentOf = new Map(rows.map((row) => [row.id, row.parentId]));
	const out = new Map<string, CommentRow[]>(rootIds.map((id) => [id, []]));
	for (const row of rows) {
		let current = row.parentId;
		const seen = new Set<string>();
		while (current && !roots.has(current) && !seen.has(current)) {
			seen.add(current);
			current = parentOf.get(current) ?? null;
		}
		if (current && roots.has(current)) out.get(current)?.push(row);
	}
	return out;
}

async function videoSummaries(db: Db, rows: readonly VideoRow[]): Promise<Map<string, VideoSummary>> {
	const unique = [...new Map(rows.map((row) => [row.id, row])).values()];
	const hydrated = await hydrateVideos(db, unique);
	return new Map(hydrated.map((video) => [video.id, toVideoSummary(video)]));
}

/** videoSummaries from videoHydrationQueries' rows loaded with the page. */
function summariesFromPage(
	rows: readonly VideoRow[],
	[files, counts, uploaders]: NonNullable<PageHydration["videos"]>,
): Map<string, VideoSummary> {
	const unique = [...new Map(rows.map((row) => [row.id, row])).values()];
	return new Map(
		shapeVideoPage(unique, files, counts, uploaders).map((video) => [video.id, toVideoSummary(video)]),
	);
}

/**
 * Shapes a page of comment rows and inlines `expand` (replies, video). The
 * page and its replies are hydrated together, alongside the video summaries:
 * one D1 round trip when the caller passes the replies (`descendants`, loaded
 * with the page), two when they have to be loaded first.
 */
async function shapeComments(
	db: Db,
	rows: readonly CommentRow[],
	videoRows: readonly VideoRow[],
	expand: ReadonlySet<CommentExpand>,
	cap: number,
	/** Whose replies to inline; default the top-level comments on the page. */
	roots: readonly string[] = rows.filter((r) => r.parentId === null).map((r) => r.id),
	/** loadDescendants(roots), when the caller already has it. */
	descendants?: readonly CommentRow[],
	/** pageHydrationQueries' rows for these rows and descendants, when the caller loaded them with the page. */
	loaded?: PageHydration,
): Promise<CommentExpanded[]> {
	const replyRoots = expand.has("replies") ? roots : [];
	const replyRows = replyRoots.length === 0 ? [] : (descendants ?? (await loadDescendants(db, replyRoots)));
	const onPage = new Set(rows.map((r) => r.id));
	const toHydrate = [...rows, ...replyRows.filter((r) => !onPage.has(r.id))];
	const [hydrated, summaries] = await Promise.all([
		loaded
			? hydrateLoadedComments(db, toHydrate, videoRows, loaded.comments)
			: hydrateComments(db, toHydrate, videoRows),
		!expand.has("video")
			? null
			: loaded?.videos
				? summariesFromPage(videoRows, loaded.videos)
				: videoSummaries(db, videoRows),
	]);
	const byId = new Map(hydrated.map((comment) => [comment.id, comment]));
	const out: CommentExpanded[] = rows.flatMap((row) => {
		const comment = byId.get(row.id);
		return comment ? [{ ...comment }] : [];
	});
	if (replyRoots.length > 0) {
		const grouped = groupUnderRoots(replyRoots, replyRows);
		for (const comment of out) {
			const group = grouped.get(comment.id);
			if (!group) continue;
			const list = group.flatMap((row) => {
				const reply = byId.get(row.id);
				return reply ? [reply] : [];
			});
			comment.replies = inline(list, cap);
		}
	}
	if (summaries) {
		for (const comment of out) {
			const video = summaries.get(comment.videoId);
			if (video) comment.video = video;
		}
	}
	return out;
}

/** The note's position: timestampSeconds, else timecode, else the range start, else the parent's, else 0. */
function resolveTimestamp(
	body: Pick<CreateBody, "timestampSeconds" | "timecode" | "range">,
	frameRate: number | null,
	parent: CommentRow | null,
	where: string,
): number {
	if (body.timestampSeconds !== undefined) return body.timestampSeconds;
	if (body.timecode !== undefined) {
		const parsed = parseTimecode(body.timecode, frameRate);
		if (!parsed.ok) {
			const frames = needsFrameRate(body.timecode);
			apiError(
				400,
				"invalid_timecode",
				`${where}Timecode "${body.timecode}" can't be used: ${timecodeProblem(parsed.error)}.`,
				{
					...(frames
						? { hint: "Send timestampSeconds, or a timecode with milliseconds like 00:01:02.500." }
						: {}),
					details: { timecode: body.timecode, frameRate },
				},
			);
		}
		return parsed.seconds;
	}
	if (body.range) return body.range.start;
	if (parent) return parent.timestampSeconds;
	return 0;
}

function newCommentRow(
	body: CreateBody,
	video: VideoRow,
	parent: CommentRow | null,
	user: UserRow,
	keyId: string | null,
	now: number,
	where = "",
): CommentRow {
	return {
		id: newId(),
		videoId: video.id,
		parentId: parent?.id ?? null,
		authorId: user.id,
		text: body.text,
		timestampSeconds: resolveTimestamp(body, video.frameRate, parent, where),
		resolved: false,
		createdAt: now,
		updatedAt: now,
		editedAt: null,
		authorKeyId: keyId,
		rangeStart: body.range?.start ?? null,
		rangeEnd: body.range?.end ?? null,
		annotation: body.annotation ?? null,
	};
}

/** comments.changed for the video page; video.changed for comment counts on folder pages. */
async function signalCommentsChanged(env: Env, db: Db, video: VideoRow): Promise<void> {
	await signalVideo(env, video.id, { type: "comments.changed", videoId: video.id });
	const teamId = await folderTeamId(db, video.projectId);
	if (teamId) {
		await signalTeam(env, teamId, { type: "video.changed", videoId: video.id, folderId: video.projectId });
	}
}

/** Emits comment events, looking each folder's team up once. Nothing for a video whose folder is gone. */
function commentEmitter(c: Context<AppEnv>) {
	const db = c.get("db");
	const teams = new Map<string, Promise<string | null>>();
	return async (
		video: VideoRow,
		type: EmitEventInput["type"],
		commentId: string,
		data: EmitEventInput["data"],
	): Promise<void> => {
		let team = teams.get(video.projectId);
		if (!team) {
			team = folderTeamId(db, video.projectId);
			teams.set(video.projectId, team);
		}
		const teamId = await team;
		if (!teamId) return;
		emitEvent(c, { type, teamId, folderId: video.projectId, videoId: video.id, commentId, data });
	};
}

async function loadVideoRows(db: Db, ids: readonly string[]): Promise<Map<string, VideoRow>> {
	const out = new Map<string, VideoRow>();
	for (const part of chunk([...new Set(ids)])) {
		for (const row of await db.select().from(videos).where(inArray(videos.id, part))) out.set(row.id, row);
	}
	return out;
}

async function loadCommentRows(db: Db, ids: readonly string[]): Promise<Map<string, CommentRow>> {
	const out = new Map<string, CommentRow>();
	for (const part of chunk([...new Set(ids)])) {
		for (const row of await db.select().from(comments).where(inArray(comments.id, part)))
			out.set(row.id, row);
	}
	return out;
}

// ---------------------------------------------------------------------------
// GET /comments

commentsRoutes.get("/comments", async (c) => {
	const db = c.get("db");
	const principal = c.get("principal");
	const query = parseQuery(c, operationQuery("comments.list")) as ListQuery;
	const expand = parseExpand(query.expand, COMMENT_EXPANDS);
	const offset = cursorOffset(query.cursor);

	// Visibility through the video: a folder- or kind-limited key never sees
	// outside, whatever video, stack, folder or ancestor the filters name.
	const conditions: SQL[] = [...videoVisibilityConditions(principal)];
	if (query.video) conditions.push(eq(comments.videoId, query.video));
	if (query.stack) {
		// A stack id, or any video id in the stack.
		conditions.push(
			sql`${videos.versionStackId} = coalesce((select s.version_stack_id from videos s where s.id = ${query.stack}), ${query.stack})`,
		);
	}
	if (query.folder) conditions.push(eq(videos.projectId, query.folder));
	if (query.ancestor) {
		conditions.push(sql`${videos.projectId} in (${folderSubtreeSql(query.ancestor)})`);
	}
	if (query.status) {
		// A thread's status is its top-level comment's; replies match when their thread does.
		const resolved = query.status === "resolved" ? 1 : 0;
		const threads = sql`select id from comments where parent_id is null and resolved = ${resolved}`;
		conditions.push(sql`(${comments.id} in (${threads}) or ${comments.id} in (${descendantIdsOf(threads)}))`);
	}
	if (query.author) {
		conditions.push(eq(comments.authorId, query.author === "me" ? principal.user.id : query.author));
	}
	if (query.mentions) {
		const target =
			query.mentions === "me"
				? principal.user
				: await db.select().from(users).where(eq(users.id, query.mentions)).get();
		if (!target) return c.json<ListResponse<CommentExpanded>>({ data: [], nextCursor: null });
		// "@Ada Lovelace" or "@ada" (the email's local part).
		const handles = [target.name.trim(), target.email.split("@")[0] ?? ""].filter((h) => h.length > 0);
		conditions.push(
			sql`(${sql.join(
				handles.map((handle) => textContains(`@${handle}`)),
				sql` or `,
			)})`,
		);
	}
	if (query.after !== undefined) conditions.push(gt(comments.createdAt, query.after));
	if (query.q) conditions.push(textContains(query.q));
	if (query.topLevel === true) conditions.push(isNull(comments.parentId));
	if (query.topLevel === false) conditions.push(isNotNull(comments.parentId));

	const order =
		query.sort === "time"
			? [asc(comments.timestampSeconds), asc(comments.createdAt), asc(comments.id)]
			: query.sort === "created"
				? [asc(comments.createdAt), asc(comments.id)]
				: [desc(comments.createdAt), desc(comments.id)];

	const where = conditions.length > 0 ? and(...conditions) : undefined;
	// One round trip: the page, the replies of its top-level comments
	// (expand=replies) and the hydration of both are keyed by the same page as
	// a subquery, so none of them waits for another.
	const pageQuery = db
		.select({ id: comments.id, parentId: comments.parentId })
		.from(comments)
		.innerJoin(videos, eq(videos.id, comments.videoId))
		.where(where)
		.orderBy(...order)
		.limit(query.limit)
		.offset(offset);
	const pageRoots = sql`select id from (${pageQuery}) where parent_id is null`;
	const ids = expand.has("replies")
		? sql`select id from (${pageQuery}) union select id from comments where id in (${descendantIdsOf(pageRoots)})`
		: sql`select id from (${pageQuery})`;
	const wave = new Wave(db);
	const rows = wave.add(
		db
			.select(COMMENT_WITH_VIDEO)
			.from(comments)
			.innerJoin(videos, eq(videos.id, comments.videoId))
			.where(where)
			.orderBy(...order)
			.limit(query.limit + 1)
			.offset(offset),
	);
	const replies = expand.has("replies") ? wave.add(loadDescendantsOf(db, pageRoots)) : null;
	const hydration = pageHydrationIn(wave, db, ids, expand);
	await wave.run();
	const descendants = replies?.();
	const loaded = hydration();
	const page = offsetPage(rows(), query.limit, offset);
	const data = await shapeComments(
		db,
		page.data.map((row) => row.comments),
		page.data.map((row) => row.videos),
		expand,
		LIST_REPLIES_CAP,
		undefined,
		descendants,
		loaded,
	);
	return c.json<ListResponse<CommentExpanded>>({ data, nextCursor: page.nextCursor });
});

// ---------------------------------------------------------------------------
// POST /comments

commentsRoutes.post("/comments", async (c) => {
	const db = c.get("db");
	const user = c.get("user");
	requireComment(user);
	const body = await parseBody(c, createCommentBody);
	const attachmentIds = [...new Set(body.attachmentIds ?? [])];
	const [video, attachable, teamId] = await Promise.all([
		getVideoOr404(db, body.videoId),
		loadAttachmentRows(db, attachmentIds),
		videoTeamId(db, body.videoId),
	]);
	requireAttachable(attachable, attachmentIds, { videoId: video.id, userId: user.id, already: 0 });
	let parent: CommentRow | null = null;
	if (body.parentId) {
		// Adapted from pingdotgg/lawn (MIT), convex/comments.ts `create`.
		parent = (await db.select().from(comments).where(eq(comments.id, body.parentId)).get()) ?? null;
		if (!parent || parent.videoId !== video.id) {
			apiError(400, "invalid_parent", "The parent comment doesn't exist or is on another video.");
		}
	}
	const row = newCommentRow(body, video, parent, user, c.get("principal").key?.id ?? null, Date.now());
	// The comment and its files land together, and the batch reads back what
	// the response needs (author, key name, mentions, attachments) after them.
	const links = linkAttachmentStatements(db, row.id, attachmentIds, 0, row.createdAt);
	const hydration = commentHydrationQueries(db, sql`select ${row.id}`);
	const results = await db.batch([db.insert(comments).values(row), ...links, ...hydration]);
	afterResponse(c, signalCommentsChanged(c.env, db, video));
	const [created] = await hydrateLoadedComments(
		db,
		[row],
		[video],
		results.slice(1 + links.length) as unknown as CommentHydrationRows,
	);
	if (!created) throw new Error("hydrateComments dropped a new comment");
	if (teamId) {
		emitEvent(c, {
			type: "comment.created",
			teamId,
			folderId: video.projectId,
			videoId: video.id,
			commentId: row.id,
			data: { comment: created },
		});
	}
	setEtag(c, created.etag);
	return c.json<{ comment: Comment }>({ comment: created }, 201);
});

// ---------------------------------------------------------------------------
// POST /comments/bulk

commentsRoutes.post("/comments/bulk", async (c) => {
	const db = c.get("db");
	const user = c.get("user");
	const keyId = c.get("principal").key?.id ?? null;
	const dryRun = isDryRun(c);
	const body = await parseBody(c, bulkCommentsBody);
	const creates = body.create ?? [];
	const resolveIds = [...new Set(body.resolve ?? [])];
	const reopenIds = [...new Set(body.reopen ?? [])];
	const deleteIds = [...new Set(body.delete ?? [])];

	// 1. Load everything the body names.
	const videoRows = await loadVideoRows(
		db,
		creates.map((item) => item.videoId),
	);
	const commentRows = await loadCommentRows(db, [
		...creates.flatMap((item) => (item.parentId ? [item.parentId] : [])),
		...resolveIds,
		...reopenIds,
		...deleteIds,
	]);

	// 2. Validate every item before writing anything.
	if (creates.length > 0) requireComment(user);
	const now = Date.now();
	const newRows = creates.map((item, i) => {
		const where = `create.${i}: `;
		const video = videoRows.get(item.videoId);
		if (!video) {
			apiError(404, "not_found", `${where}Video ${item.videoId} not found.`, {
				details: { id: item.videoId },
			});
		}
		let parent: CommentRow | null = null;
		if (item.parentId) {
			parent = commentRows.get(item.parentId) ?? null;
			if (!parent || parent.videoId !== video.id) {
				apiError(
					400,
					"invalid_parent",
					`${where}Parent ${item.parentId} doesn't exist or is on another video.`,
					{ details: { id: item.parentId } },
				);
			}
		}
		return newCommentRow(item, video, parent, user, keyId, now, where);
	});
	const existing = (ids: readonly string[], field: string) =>
		ids.map((id) => {
			const row = commentRows.get(id);
			if (!row) apiError(404, "not_found", `${field}: Comment ${id} not found.`, { details: { id } });
			return row;
		});
	const toResolve = existing(resolveIds, "resolve");
	const toReopen = existing(reopenIds, "reopen");
	const toDelete = existing(deleteIds, "delete");
	if ((toResolve.length > 0 || toReopen.length > 0) && !canResolveComment(user)) {
		apiError(403, "forbidden", "Viewers can't resolve or reopen comments.");
	}
	for (const row of toDelete) {
		if (!canEditComment(user, row)) {
			apiError(403, "forbidden", `delete: Comment ${row.id} isn't yours; you can only delete your own.`, {
				details: { id: row.id },
			});
		}
	}
	const both = resolveIds.find((id) => reopenIds.includes(id));
	if (both) {
		apiError(400, "invalid_body", `Comment ${both} is in both resolve and reopen.`, {
			details: { id: both },
		});
	}
	// Everything the deletes remove, replies at any depth included.
	const descendants = await loadDescendants(db, deleteIds);
	const deletedIds = [...new Set([...deleteIds, ...descendants.map((row) => row.id)])];
	const deleted = new Set(deletedIds);
	const clash = [...resolveIds, ...reopenIds].find((id) => deleted.has(id));
	if (clash) {
		apiError(
			400,
			"invalid_body",
			`Comment ${clash} is deleted by this request, so it can't also be resolved or reopened.`,
			{ details: { id: clash } },
		);
	}
	const orphan = creates.find((item) => item.parentId && deleted.has(item.parentId));
	if (orphan) {
		apiError(400, "invalid_parent", `Parent ${orphan.parentId} is deleted by this request.`, {
			details: { id: orphan.parentId },
		});
	}

	// 3. The state after the write. Already resolved (or open) comments are
	// returned as they are and don't change or emit.
	const resolvedChanged = toResolve.filter((row) => !row.resolved);
	const reopenedChanged = toReopen.filter((row) => row.resolved);
	const withResolved = (row: CommentRow, resolved: boolean): CommentRow =>
		row.resolved === resolved ? row : { ...row, resolved, updatedAt: now };
	// One event per deleted thread: deletes under another delete ride along with it.
	const descendantIds = new Set(descendants.map((row) => row.id));
	const deleteRoots = toDelete.filter((row) => !descendantIds.has(row.id));
	const others = [...toResolve, ...toReopen, ...toDelete].map((row) => row.videoId);
	for (const [id, row] of await loadVideoRows(
		db,
		others.filter((id) => !videoRows.has(id)),
	)) {
		videoRows.set(id, row);
	}
	const allVideos = [...videoRows.values()];
	const [created, resolved, reopened, removed] = await Promise.all([
		hydrateComments(db, newRows, allVideos),
		hydrateComments(
			db,
			toResolve.map((row) => withResolved(row, true)),
			allVideos,
		),
		hydrateComments(
			db,
			toReopen.map((row) => withResolved(row, false)),
			allVideos,
		),
		hydrateComments(db, deleteRoots, allVideos),
	]);
	const result: BulkCommentsResult = { dryRun, created, resolved, reopened, deleted: deletedIds };
	if (dryRun) return c.json<BulkCommentsResult>(result);

	// 4. One D1 batch (a transaction): all of it lands, or none of it.
	const statements: BatchItem<"sqlite">[] = [];
	for (let i = 0; i < newRows.length; i += INSERT_ROWS_PER_STATEMENT) {
		statements.push(db.insert(comments).values(newRows.slice(i, i + INSERT_ROWS_PER_STATEMENT)));
	}
	for (const part of chunk(resolvedChanged.map((row) => row.id))) {
		statements.push(
			db.update(comments).set({ resolved: true, updatedAt: now }).where(inArray(comments.id, part)),
		);
	}
	for (const part of chunk(reopenedChanged.map((row) => row.id))) {
		statements.push(
			db.update(comments).set({ resolved: false, updatedAt: now }).where(inArray(comments.id, part)),
		);
	}
	for (const part of chunk(deletedIds))
		statements.push(db.delete(comments).where(inArray(comments.id, part)));
	await runBatch(db, statements);
	if (deletedIds.length > 0) afterResponse(c, purgeCommentAttachments(c.env, db, deletedIds));

	// 5. Realtime signals per video, then one event per affected comment.
	const touched = new Set(
		[...newRows, ...resolvedChanged, ...reopenedChanged, ...deleteRoots].map((row) => row.videoId),
	);
	for (const id of touched) {
		const video = videoRows.get(id);
		if (video) afterResponse(c, signalCommentsChanged(c.env, db, video));
	}
	const emit = commentEmitter(c);
	const emits: Promise<void>[] = [];
	const changed = new Set([...resolvedChanged, ...reopenedChanged].map((row) => row.id));
	const events: [EmitEventInput["type"], Comment[], boolean][] = [
		["comment.created", created, false],
		["comment.resolved", resolved, true],
		["comment.reopened", reopened, true],
	];
	for (const [type, list, onlyChanged] of events) {
		for (const comment of list) {
			const video = videoRows.get(comment.videoId);
			if (video && (!onlyChanged || changed.has(comment.id))) {
				emits.push(emit(video, type, comment.id, { comment }));
			}
		}
	}
	const threads = groupUnderRoots(
		deleteRoots.map((row) => row.id),
		descendants,
	);
	for (const comment of removed) {
		const video = videoRows.get(comment.videoId);
		const commentIds = [comment.id, ...(threads.get(comment.id) ?? []).map((row) => row.id)];
		if (video) emits.push(emit(video, "comment.deleted", comment.id, { previous: comment, commentIds }));
	}
	await Promise.all(emits);
	return c.json<BulkCommentsResult>(result);
});

// ---------------------------------------------------------------------------
// GET /comments/:commentId

commentsRoutes.get("/comments/:commentId", async (c) => {
	const db = c.get("db");
	const query = parseQuery(c, operationQuery("comments.get")) as { expand?: string };
	const expand = parseExpand(query.expand, COMMENT_EXPANDS);
	const commentId = c.req.param("commentId");
	// The comment, its video, (expand=replies) what sits under it and the
	// hydration of all of them, in one round trip.
	const self = sql`select ${commentId}`;
	const ids = expand.has("replies")
		? sql`select id from comments where id = ${commentId} or id in (${descendantIdsOf(self)})`
		: sql`select id from comments where id = ${commentId}`;
	const wave = new Wave(db);
	const rows = wave.add(
		db
			.select(COMMENT_WITH_VIDEO)
			.from(comments)
			.innerJoin(videos, eq(videos.id, comments.videoId))
			.where(eq(comments.id, commentId))
			.limit(1),
	);
	const replies = expand.has("replies") ? wave.add(loadDescendantsOf(db, self)) : null;
	const hydration = pageHydrationIn(wave, db, ids, expand);
	await wave.run();
	const found = rows()[0];
	const descendants = replies?.();
	const loaded = hydration();
	if (!found) apiError(404, "not_found", "Comment not found.");
	const row = found.comments;
	// expand=replies on a reply lists what sits under that reply.
	const [comment] = await shapeComments(
		db,
		[row],
		[found.videos],
		expand,
		GET_REPLIES_CAP,
		[row.id],
		descendants,
		loaded,
	);
	if (!comment) apiError(404, "not_found", "Comment not found.");
	setEtag(c, comment.etag);
	return c.json<{ comment: CommentExpanded }>({ comment });
});

// ---------------------------------------------------------------------------
// PATCH /comments/:commentId

commentsRoutes.patch("/comments/:commentId", async (c) => {
	const db = c.get("db");
	const user = c.get("user");
	const current = await getCommentOr404(db, c.req.param("commentId"));
	checkIfMatch(c, etagOf(current.updatedAt));
	const body = await parseBody(c, updateCommentBody);

	const authorOnly = (["text", "range", "annotation"] as const).filter((field) => body[field] !== undefined);
	if (authorOnly.length > 0 && current.authorId !== user.id) {
		apiError(403, "forbidden", `Only the author can change a comment's ${authorOnly.join(", ")}.`, {
			hint: "Reply instead, or ask the author to edit it.",
		});
	}
	if (body.resolved !== undefined && !canResolveComment(user)) {
		apiError(403, "forbidden", "Viewers can't resolve or reopen comments.");
	}

	const now = Date.now();
	const fields: Partial<CommentRow> = {};
	// Only a real change counts as an edit; resolving or reopening never sets editedAt.
	if (body.text !== undefined && body.text !== current.text) {
		fields.text = body.text;
		fields.editedAt = now;
	}
	if (body.range !== undefined) {
		const start = body.range?.start ?? null;
		const end = body.range?.end ?? null;
		if (start !== current.rangeStart || end !== current.rangeEnd) {
			fields.rangeStart = start;
			fields.rangeEnd = end;
		}
	}
	if (
		body.annotation !== undefined &&
		JSON.stringify(body.annotation) !== JSON.stringify(current.annotation ?? null)
	) {
		fields.annotation = body.annotation;
	}
	if (body.resolved !== undefined && body.resolved !== current.resolved) fields.resolved = body.resolved;

	const video = await getVideoOr404(db, current.videoId);
	let row = current;
	if (Object.keys(fields).length > 0) {
		const [updated] = await db
			.update(comments)
			.set({ ...fields, updatedAt: now })
			.where(eq(comments.id, current.id))
			.returning();
		if (!updated) apiError(404, "not_found", "Comment not found.");
		row = updated;
		afterResponse(c, signalCommentsChanged(c.env, db, video));
	}
	const [comment, previous] = await hydrateComments(db, [row, current], [video]);
	if (!comment || !previous) throw new Error("hydrateComments dropped a comment");
	const emit = commentEmitter(c);
	if ("text" in fields || "rangeStart" in fields || "annotation" in fields) {
		await emit(video, "comment.updated", row.id, { comment, previous });
	}
	if ("resolved" in fields) {
		await emit(video, row.resolved ? "comment.resolved" : "comment.reopened", row.id, { comment });
	}
	setEtag(c, comment.etag);
	return c.json<{ comment: Comment }>({ comment });
});

// ---------------------------------------------------------------------------
// DELETE /comments/:commentId

commentsRoutes.delete("/comments/:commentId", async (c) => {
	const db = c.get("db");
	const dryRun = isDryRun(c);
	const row = await getCommentOr404(db, c.req.param("commentId"));
	if (!canEditComment(c.get("user"), row)) {
		apiError(403, "forbidden", "You can only delete your own comments.", {
			hint: "Ask the author or an admin to delete it, or resolve it instead.",
		});
	}
	// The comment and its replies, at any depth.
	const descendants = await loadDescendants(db, [row.id]);
	const commentIds = [...new Set([row.id, ...descendants.map((r) => r.id)])];
	const result: DeleteResult = {
		id: row.id,
		dryRun,
		deleted: !dryRun,
		removes: { folders: 0, videos: 0, comments: commentIds.length, files: 0, bytes: 0 },
		folderIds: [],
		videoIds: [],
		commentIds,
	};
	if (dryRun) return c.json<DeleteResult>(result);

	const video = await getVideoOr404(db, row.videoId);
	const [previous] = await hydrateComments(db, [row], [video]);
	await runBatch(
		db,
		chunk(commentIds).map((part) => db.delete(comments).where(inArray(comments.id, part))),
	);
	afterResponse(c, purgeCommentAttachments(c.env, db, commentIds));
	afterResponse(c, signalCommentsChanged(c.env, db, video));
	await commentEmitter(c)(video, "comment.deleted", row.id, { previous: previous ?? null, commentIds });
	return c.json<DeleteResult>(result);
});
