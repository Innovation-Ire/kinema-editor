// Videos: the team-wide list, create, read (with expand=), edit (move, rename
// variant, pick), delete and bulk update. Versions and variants are in
// versions.ts, links in links.ts; shared stack helpers in video-store.ts.
// Registry entries: shared/operations/videos.ts.
import { and, asc, desc, eq, gt, inArray, isNull, ne, not, or, type SQL, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { type Context, Hono } from "hono";
import type { z } from "zod";
import {
	bulkUpdateVideosBody,
	createVideoBody,
	type DeleteResult,
	type FolderRef,
	updateVideoBody,
	VIDEO_KINDS,
	VIDEO_STATUSES,
	type VideoExpanded,
	WORKFLOW_STATUSES,
} from "#shared/contract.ts";
import {
	type deleteVideoQuery,
	type getVideoQuery,
	type listVideosQuery,
	MAX_LIST_IDS,
	VIDEO_EXPAND_CAPS,
	VIDEO_EXPANDS,
} from "#shared/operations/videos.ts";
import { photoTypes } from "#shared/photos.ts";
import { splitList } from "#shared/query.ts";
import { currentTeam } from "../bootstrap.ts";
import type { Db, ProjectRow, VideoRow } from "../db/client.ts";
import { comments, projects, videoFiles, videos } from "../db/schema.ts";
import type { Wave } from "../db/wave.ts";
import { emitEvent } from "../events/emit.ts";
import { type AppEnv, apiError, newId } from "../http.ts";
import { chunk, getVideoOr404, parseBody, requireWrite, runBatch } from "./access.ts";
import {
	checkIfMatch,
	cursorOffset,
	etagOf,
	inline,
	offsetPage,
	operationQuery,
	parseExpand,
	parseQuery,
	setEtag,
} from "./conventions.ts";
import { folderSubtreeSql, likePattern } from "./folder-scope.ts";
import { breadcrumbsFromChain, folderChainQuery } from "./folders.ts";
import {
	principalCanSeeResource,
	trimPath,
	videoVisibilityConditions,
	visibleProjectIdsIn,
} from "./key-scope.ts";
import {
	breadcrumbsFromMap,
	commentHydrationQueries,
	hydrateLoadedComments,
	hydrateVideo,
	hydrateVideos,
	loadBreadcrumbs,
	loadVideoQueries,
	type QueryRows,
	shapeVideoPage,
	videoFromRows,
	videoHydrationQueries,
} from "./mappers.ts";
import { validateMetadata } from "./metadata.ts";
import { hotRoute, type PlanInput, type Shape } from "./prefetch.ts";
import { moveToTrash } from "./trash.ts";
import {
	emitVideoEvent,
	folderTeamId,
	isUniqueViolation,
	linkedFromRows,
	linkedVideosQueries,
	loadStack,
	loadVideoFiles,
	signalVideosChanged,
	stackHeadStatement,
	storedBytes,
	toVersionGroups,
	videoTeamId,
} from "./video-store.ts";
export const videosRoutes = new Hono<AppEnv>();

// ---------------------------------------------------------------------------
// Helpers

/** The caller's team (apps/worker/bootstrap.ts; usually loaded with the caller, so free). */
async function callerTeamId(db: Db): Promise<string> {
	return (await currentTeam(db)).id;
}

/** A comma list of enum values; 400 invalid_query naming the first unknown one. */
function enumList<T extends string>(value: string | undefined, allowed: readonly T[], name: string): T[] {
	const values = splitList(value);
	const unknown = values.find((v) => !(allowed as readonly string[]).includes(v));
	if (unknown !== undefined) {
		apiError(400, "invalid_query", `${name}: unknown value "${unknown}". Use ${allowed.join(", ")}.`);
	}
	return values as T[];
}

function folderNotFound(): never {
	apiError(404, "not_found", "Folder not found.", { hint: "Use a folder id from GET /folders." });
}

async function folderExists(db: Db, folderId: string): Promise<boolean> {
	return !!(await db.select({ id: projects.id }).from(projects).where(eq(projects.id, folderId)).get());
}

/** A move destination: must exist in the same team; 400 invalid_folder otherwise. */
async function destinationFolder(db: Db, folderId: string, teamId: string | null): Promise<ProjectRow> {
	const target = await db.select().from(projects).where(eq(projects.id, folderId)).get();
	if (!target || (teamId !== null && target.teamId !== teamId)) {
		apiError(400, "invalid_folder", "The destination folder doesn't exist.");
	}
	return target;
}

async function folderRef(
	db: Db,
	folder: ProjectRow,
	visible: ReadonlySet<string> | null,
	byId?: ReadonlyMap<string, ProjectRow>,
): Promise<FolderRef> {
	const path = byId ? breadcrumbsFromMap(byId, folder.id) : await loadBreadcrumbs(db, folder);
	return { id: folder.id, name: folder.name, path: trimPath(path, visible) };
}

// ---------------------------------------------------------------------------
// GET /videos

// A hot route (apps/worker/api/prefetch.ts): for an unconstrained caller the page
// and its shaping can ride in the auth batch.
videosRoutes.get(
	"/videos",
	hotRoute("videos.list", {
		plan: planVideoList,
	}),
);

async function planVideoList(
	c: Context<AppEnv>,
	wave: Wave,
	{ db, viewer: principal, teamId: teamIdOf, prefetch }: PlanInput,
): Promise<Shape | null> {
	const query = parseQuery(c, operationQuery("videos.list")) as z.output<typeof listVideosQuery>;
	const expand = parseExpand(query.expand, ["folder"] as const);
	const kinds = enumList(query.kind, VIDEO_KINDS, "kind");
	const statuses = enumList(query.status, VIDEO_STATUSES, "status");
	const workflow = enumList(query.workflowStatus, WORKFLOW_STATUSES, "workflowStatus");
	const ids = splitList(query.ids);
	if (ids.length > MAX_LIST_IDS) apiError(400, "invalid_query", `ids: at most ${MAX_LIST_IDS} ids.`);
	const offset = cursorOffset(query.cursor);
	const empty = () => c.json({ data: [], nextCursor: null });
	// linkedTo reads the other video before the page: not before authentication.
	if (prefetch && query.linkedTo) return null;
	const teamId = await teamIdOf();
	if (!teamId) return empty;

	const conditions: SQL[] = [eq(projects.teamId, teamId), ...videoVisibilityConditions(principal)];
	if (query.folder) conditions.push(eq(videos.projectId, query.folder));
	if (query.ancestor) conditions.push(sql`${videos.projectId} in (${folderSubtreeSql(query.ancestor)})`);
	if (kinds.length > 0) conditions.push(inArray(videos.kind, kinds));
	if (query.media) {
		// The source MIME type is available before processing assigns the codec.
		const photo = sql`(coalesce(${videos.codec}, '') in ${photoTypes} or exists(
			select 1 from ${videoFiles} where ${videoFiles.videoId} = ${videos.id}
			and ${videoFiles.role} = 'source' and ${videoFiles.contentType} in ${photoTypes}
		))`;
		conditions.push(query.media === "photo" ? photo : not(photo));
	}
	if (statuses.length > 0) conditions.push(inArray(videos.status, statuses));
	if (workflow.length > 0) conditions.push(inArray(videos.workflowStatus, workflow));
	if (query.value !== undefined && !query.field)
		apiError(400, "invalid_query", "A metadata value needs a field id.");
	if (query.field)
		conditions.push(
			sql`exists(select 1 from json_each(${videos.metadata}) m where m.key=${query.field} ${query.value === undefined ? sql`` : sql`and m.value=${query.value}`})`,
		);
	if (query.q) conditions.push(sql`${videos.title} like ${likePattern(query.q)} escape '\\'`);
	if (query.updatedAfter !== undefined) conditions.push(gt(videos.updatedAt, query.updatedAfter));
	// One bound JSON parameter, not one per id: 100 ids plus the rest of the
	// statement would pass D1's 100-parameter limit.
	if (ids.length > 0)
		conditions.push(sql`${videos.id} in (select value from json_each(${JSON.stringify(ids)}))`);
	if (query.stack) {
		// Any video id of the stack works, as does the stack id itself.
		conditions.push(
			sql`${videos.versionStackId} = coalesce((select s.version_stack_id from videos s where s.id = ${query.stack}), ${query.stack})`,
		);
	}
	if (query.linkedTo) {
		// A key that can't see the other end learns nothing about its links.
		const other = await db
			.select({ projectId: videos.projectId, kind: videos.kind })
			.from(videos)
			.where(eq(videos.id, query.linkedTo))
			.get();
		const visible =
			!!other &&
			(await principalCanSeeResource(db, c.var.principal, {
				projectId: other.projectId,
				videoKind: other.kind,
			}));
		if (!visible) return empty;
		conditions.push(
			sql`${videos.id} in (select raw_id from video_links where cut_id = ${query.linkedTo}
				union select cut_id from video_links where raw_id = ${query.linkedTo})`,
		);
	}
	const latestOnly = query.latestOnly ?? !(query.stack || ids.length > 0);
	if (latestOnly) conditions.push(isNull(videos.supersededById));

	const order = {
		recent: [desc(videos.updatedAt), desc(videos.id)],
		created: [asc(videos.createdAt), asc(videos.id)],
		"-created": [desc(videos.createdAt), desc(videos.id)],
		title: [asc(sql`${videos.title} collate nocase`), asc(videos.id)],
	}[query.sort];

	// The page and its shaping (files, comment counts, uploaders keyed by the
	// page as a subquery) in one batch. expand=folder needs the team's folders
	// and the key's visible set; neither depends on the page, so they ride along.
	const where = and(...conditions);
	const pageIds = db
		.select({ id: videos.id })
		.from(videos)
		.innerJoin(projects, eq(projects.id, videos.projectId))
		.where(where)
		.orderBy(...order)
		.limit(query.limit + 1)
		.offset(offset);
	const withFolder = expand.has("folder");
	const pageRows = wave.addAll([
		db
			.select({ video: videos })
			.from(videos)
			.innerJoin(projects, eq(projects.id, videos.projectId))
			.where(where)
			.orderBy(...order)
			.limit(query.limit + 1)
			.offset(offset),
		...videoHydrationQueries(db, pageIds),
	] as const);
	const folderRows = withFolder
		? wave.add(db.select().from(projects).where(eq(projects.teamId, teamId)))
		: null;
	const visibleSet = withFolder ? visibleProjectIdsIn(wave, db, principal) : () => null;
	return async () => {
		const [rows, files, counts, uploaders] = pageRows();
		const teamFolders = folderRows ? folderRows() : [];
		const visible = visibleSet();
		const page = offsetPage(
			rows.map((r) => r.video),
			query.limit,
			offset,
		);
		const hydrated = shapeVideoPage(page.data, files, counts, uploaders);
		if (!withFolder) return c.json({ data: hydrated, nextCursor: page.nextCursor });

		const byId = new Map(teamFolders.map((p) => [p.id, p]));
		const data: VideoExpanded[] = [];
		for (const video of hydrated) {
			const folder = byId.get(video.folderId);
			data.push(folder ? { ...video, folder: await folderRef(db, folder, visible, byId) } : video);
		}
		return c.json({ data, nextCursor: page.nextCursor });
	};
}

// ---------------------------------------------------------------------------
// POST /videos

videosRoutes.post("/videos", async (c) => {
	const { db, user } = c.var;
	requireWrite(user);
	const body = await parseBody(c, createVideoBody);
	const folder = await db.select().from(projects).where(eq(projects.id, body.folderId)).get();
	if (!folder) folderNotFound();

	const id = newId();
	const now = Date.now();
	try {
		// project_id comes from a subquery: if the folder is deleted between the
		// check above and this batch it is NULL, the NOT NULL constraint fails
		// and the whole batch rolls back (answered with a 404 below).
		await db.batch([
			db.insert(videos).values({
				id,
				projectId: sql`(select p.id from projects p where p.id = ${folder.id})`,
				kind: body.kind,
				title: body.title,
				description: body.description ?? null,
				status: "uploading",
				workflowStatus: "review",
				resolutionTier: body.resolutionTier,
				versionStackId: id,
				versionNumber: 1,
				variant: body.variant ?? null,
				picked: false,
				uploadedById: user.id,
				createdAt: now,
				updatedAt: now,
			}),
			db.insert(videoFiles).values([
				{ videoId: id, role: "source", status: "missing", updatedAt: now },
				{ videoId: id, role: "proxy", status: "missing", updatedAt: now },
			]),
		]);
	} catch (error) {
		if (!(await folderExists(db, folder.id))) folderNotFound();
		throw error;
	}

	const row = await getVideoOr404(db, id);
	const video = await hydrateVideo(db, row);
	signalVideosChanged(c, folder.teamId, [row]);
	emitEvent(c, {
		type: "video.created",
		teamId: folder.teamId,
		folderId: folder.id,
		videoId: id,
		data: { video },
	});
	setEtag(c, video.etag);
	return c.json({ video }, 201);
});

// ---------------------------------------------------------------------------
// GET /videos/:videoId

/** expand=comments or comments.open on GET /videos/:id (needs comments:read). */
function wantsComments(expand: ReadonlySet<string>): boolean {
	return expand.has("comments") || expand.has("comments.open");
}

// A hot route (apps/worker/api/prefetch.ts): the row and every expansion can ride
// in the auth batch, keyed by the gated video id.
videosRoutes.get(
	"/videos/:videoId",
	hotRoute("videos.get", {
		extraScopes: (c) =>
			wantsComments(parseExpand(c.req.query("expand"), VIDEO_EXPANDS)) ? ["comments:read"] : [],
		plan: planVideoGet,
	}),
);

async function planVideoGet(
	c: Context<AppEnv>,
	wave: Wave,
	{ db, viewer: principal, params, id }: PlanInput,
): Promise<Shape> {
	const query = parseQuery(c, operationQuery("videos.get")) as z.output<typeof getVideoQuery>;
	const expand = parseExpand(query.expand, VIDEO_EXPANDS);
	const withComments = wantsComments(expand);
	if (withComments && !principal.effectiveScopes.has("comments:read")) {
		apiError(403, "insufficient_scope", "expand=comments needs the comments:read scope.", {
			details: { missingScopes: ["comments:read"] },
		});
	}
	// The row, files, counts and uploader, and every expansion, are keyed by
	// the video id alone (its folder, stack and kind as scalar subqueries), so
	// they all go in one batch: one round trip, one D1 request.
	const videoId = params.videoId ?? "";
	const key = id(videoId);
	const ofVideo = (column: string) => sql`(select v.${sql.raw(column)} from videos v where v.id = ${key})`;
	const base = wave.addAll(loadVideoQueries(db, key));

	const folder = expand.has("folder")
		? {
				row: wave.add(
					db
						.select()
						.from(projects)
						.where(eq(projects.id, ofVideo("project_id")))
						.limit(1),
				),
				chain: wave.add(folderChainQuery(db, ofVideo("project_id"))),
				visible: visibleProjectIdsIn(wave, db, principal),
			}
		: null;

	// The whole stack shares the video's folder and kind, so a key that can see this video sees it all.
	const inStack = eq(videos.versionStackId, ofVideo("version_stack_id"));
	const stack =
		expand.has("versions") || expand.has("variants")
			? wave.addAll([
					db
						.select()
						.from(videos)
						.where(inStack)
						.orderBy(asc(videos.versionNumber), asc(videos.createdAt), sql`videos.rowid`),
					...videoHydrationQueries(db, db.select({ id: videos.id }).from(videos).where(inStack)),
				] as const)
			: null;

	const links = expand.has("links")
		? wave.addAll(linkedVideosQueries(db, principal, key, VIDEO_EXPAND_CAPS.links + 1))
		: null;

	const commentRows = withComments ? commentsExpansion(wave, db, key, !expand.has("comments")) : null;

	return async () => {
		const loaded = videoFromRows(videoId, base());
		if (!loaded) apiError(404, "not_found", "Video not found.");
		const { row } = loaded;
		const video: VideoExpanded = loaded.video;

		if (folder) {
			const folderRow = folder.row()[0];
			if (folderRow) {
				video.folder = {
					id: folderRow.id,
					name: folderRow.name,
					path: trimPath(breadcrumbsFromChain(folderRow, folder.chain()), folder.visible()),
				};
			}
		}
		if (stack) {
			const [stackRows, files, counts, uploaders] = stack();
			const groups = toVersionGroups(shapeVideoPage(stackRows, files, counts, uploaders));
			if (expand.has("versions")) video.versions = inline(groups, VIDEO_EXPAND_CAPS.versions);
			if (expand.has("variants")) {
				const variants = groups.find((g) => g.versionNumber === row.versionNumber)?.variants ?? [
					loaded.video,
				];
				video.variants = inline(variants, VIDEO_EXPAND_CAPS.variants);
			}
		}
		if (links) {
			const { rows, files, counts, uploaders } = linkedFromRows(links());
			video.links = inline(shapeVideoPage(rows, files, counts, uploaders), VIDEO_EXPAND_CAPS.links);
		}
		if (commentRows) {
			const [rows, hydration] = commentRows();
			video.comments = inline(
				await hydrateLoadedComments(db, rows, [row], hydration),
				VIDEO_EXPAND_CAPS.comments,
			);
		}

		setEtag(c, video.etag);
		return c.json({ video });
	};
}

/**
 * expand=comments (or comments.open) of GET /videos/:id, added to its wave:
 * the video's comments (open threads only when `openOnly`) and their
 * hydration keyed by the same rows.
 */
function commentsExpansion(wave: Wave, db: Db, videoId: string | SQL, openOnly: boolean) {
	const openThreads = sql`(select o.id from comments o where o.video_id = ${videoId} and o.parent_id is null and o.resolved = 0)`;
	const where = and(
		eq(comments.videoId, videoId),
		openOnly
			? or(sql`${comments.id} in ${openThreads}`, sql`${comments.parentId} in ${openThreads}`)
			: undefined,
	);
	const order = [asc(comments.timestampSeconds), asc(comments.createdAt), asc(comments.id)];
	const rows = wave.add(
		db
			.select()
			.from(comments)
			.where(where)
			.orderBy(...order)
			.limit(VIDEO_EXPAND_CAPS.comments + 1),
	);
	const ids = db
		.select({ id: comments.id })
		.from(comments)
		.where(where)
		.orderBy(...order)
		.limit(VIDEO_EXPAND_CAPS.comments + 1);
	const hydration = wave.addAll(commentHydrationQueries(db, sql`select id from (${ids})`));
	return () => [rows(), hydration()] as const;
}

// ---------------------------------------------------------------------------
// PATCH /videos/:videoId

/** The head of the video's stack (id and folder), by video id. */
function stackHeadOf(db: Db, videoId: string) {
	return db
		.select({ id: videos.id, projectId: videos.projectId })
		.from(videos)
		.where(
			and(
				eq(videos.versionStackId, sql`(select v.version_stack_id from videos v where v.id = ${videoId})`),
				isNull(videos.supersededById),
			),
		)
		.limit(1);
}

videosRoutes.patch("/videos/:videoId", async (c) => {
	const { db, user } = c.var;
	requireWrite(user);
	const videoId = c.req.param("videoId");
	// The video, its folder's team and its stack's head in one round trip (all keyed by the id).
	const [row, teamId, headBefore] = await Promise.all([
		getVideoOr404(db, videoId),
		videoTeamId(db, videoId),
		stackHeadOf(db, videoId).get(),
	]);
	const body = await parseBody(c, updateVideoBody);
	checkIfMatch(c, etagOf(row.updatedAt));
	const now = Math.max(Date.now(), row.updatedAt + 1);

	if (body.metadata !== undefined) {
		if (!teamId) apiError(404, "not_found", "Folder no longer exists.");
		await validateMetadata(c.env, teamId, body.metadata);
	}
	const fields: Partial<typeof videos.$inferInsert> = {};
	const previous: Record<string, unknown> = {};
	if (body.metadata !== undefined) {
		fields.metadata = body.metadata;
		previous.metadata = row.metadata;
	}
	if (body.title !== undefined && body.title !== row.title) {
		fields.title = body.title;
		previous.title = row.title;
	}
	if (body.description !== undefined && body.description !== row.description) {
		fields.description = body.description;
		previous.description = row.description;
	}
	if (body.workflowStatus !== undefined && body.workflowStatus !== row.workflowStatus) {
		fields.workflowStatus = body.workflowStatus;
		previous.workflowStatus = row.workflowStatus;
	}
	if (body.thumbnailTimeSeconds !== undefined && body.thumbnailTimeSeconds !== row.thumbnailTimeSeconds) {
		fields.thumbnailTimeSeconds = body.thumbnailTimeSeconds;
		previous.thumbnailTimeSeconds = row.thumbnailTimeSeconds;
	}
	if (body.variant !== undefined && body.variant !== row.variant) {
		fields.variant = body.variant;
		previous.variant = row.variant;
	}
	const picking = body.picked !== undefined && body.picked !== row.picked;
	if (picking) {
		fields.picked = body.picked;
		previous.picked = row.picked;
	}
	let target: ProjectRow | null = null;
	if (body.folderId !== undefined && body.folderId !== row.projectId) {
		target = await destinationFolder(db, body.folderId, teamId);
		previous.folderId = row.projectId;
	}

	if (Object.keys(previous).length === 0) {
		const video = await hydrateVideo(db, row);
		setEtag(c, video.etag);
		return c.json({ video });
	}

	const statements: BatchItem<"sqlite">[] = [];
	// Metadata edits replace a map. Check the etag in the write as well
	// as on the initial read, since validating members can take another trip.
	const guardMetadata =
		body.metadata !== undefined &&
		!!c.req.header("if-match") &&
		c.req.header("if-match") !== "*" &&
		!target &&
		!picking;
	if (Object.keys(fields).length > 0) {
		statements.push(
			db
				.update(videos)
				.set({ ...fields, updatedAt: now })
				.where(and(eq(videos.id, row.id), guardMetadata ? eq(videos.updatedAt, row.updatedAt) : undefined)),
		);
	}
	if (picking && body.picked) {
		// One pick per version: unpick the siblings (read at batch time, in case of a reorder).
		statements.push(
			db
				.update(videos)
				.set({ picked: false, updatedAt: now })
				.where(
					and(
						eq(videos.versionStackId, row.versionStackId),
						sql`${videos.versionNumber} = (select v.version_number from videos v where v.id = ${row.id})`,
						ne(videos.id, row.id),
						eq(videos.picked, true),
					),
				),
		);
	}
	if (target) {
		// The whole stack moves together.
		statements.push(
			db
				.update(videos)
				.set({ projectId: target.id, updatedAt: now })
				.where(eq(videos.versionStackId, row.versionStackId)),
		);
	}
	if (picking) statements.push(stackHeadStatement(db, row.versionStackId));
	// The writes, then the updated video (shaped) and the stack's head, in one
	// batch: its statements run in order, so the reads see the writes.
	const reads = [...loadVideoQueries(db, row.id), stackHeadOf(db, row.id)] as const;
	let results: unknown[];
	try {
		results = await db.batch([...statements, ...reads] as unknown as [
			BatchItem<"sqlite">,
			...BatchItem<"sqlite">[],
		]);
	} catch (error) {
		if (isUniqueViolation(error)) {
			apiError(
				409,
				"variant_exists",
				`Version ${row.versionNumber} already has a variant named "${body.variant}".`,
				{
					hint:
						body.variant === null
							? "Name this video first; a version can have one unlabelled video."
							: undefined,
				},
			);
		}
		throw error;
	}

	if (guardMetadata && (results[0] as D1Result).meta.changes === 0)
		apiError(412, "precondition_failed", "Metadata changed while you were editing. Reload and try again.");
	const [found, files, counts, uploader, heads] = results.slice(statements.length) as unknown as QueryRows<
		typeof reads
	>;
	const loaded = videoFromRows(row.id, [found, files, counts, uploader]);
	if (!loaded) apiError(404, "not_found", "Video not found.");
	const { row: updated, video } = loaded;
	const headAfter = heads[0];
	signalVideosChanged(
		c,
		teamId,
		[
			{ id: row.id, projectId: row.projectId },
			updated,
			...(headBefore && headBefore.id !== headAfter?.id ? [headBefore] : []),
			...(headAfter ? [headAfter] : []),
		].filter((v) => v !== undefined),
	);
	await emitVideoEvent(
		c,
		updated,
		picking && body.picked ? "video.variant.picked" : "video.updated",
		{ previous },
		{ teamId, video },
	);
	setEtag(c, video.etag);
	return c.json({ video });
});

// ---------------------------------------------------------------------------
// DELETE /videos/:videoId

videosRoutes.delete("/videos/:videoId", async (c) => {
	const { db, user } = c.var;
	requireWrite(user);
	const row = await getVideoOr404(db, c.req.param("videoId"));
	const query = parseQuery(c, operationQuery("videos.delete")) as z.output<typeof deleteVideoQuery>;
	const dryRun = query.dryRun ?? false;
	const wholeStack = query.stack ?? false;

	const targets = wholeStack ? await loadStack(db, row.versionStackId) : [row];
	const videoIds = targets.map((t) => t.id);
	const files = await loadVideoFiles(db, videoIds);
	const commentIds: string[] = [];
	for (const part of chunk(videoIds)) {
		const found = await db.select({ id: comments.id }).from(comments).where(inArray(comments.videoId, part));
		commentIds.push(...found.map((f) => f.id));
	}
	const stored = files.filter((f) => f.key !== null);
	const result: DeleteResult = {
		id: row.id,
		dryRun,
		deleted: !dryRun,
		removes: {
			folders: 0,
			videos: videoIds.length,
			comments: commentIds.length,
			files: stored.length,
			bytes: storedBytes(files),
		},
		folderIds: [],
		videoIds,
		commentIds,
	};
	if (dryRun) return c.json(result);

	const teamId = await folderTeamId(db, row.projectId);
	const previous = await hydrateVideo(db, row);
	if (!teamId) apiError(404, "not_found", "Folder no longer exists.");
	await moveToTrash(c.env, {
		rootId: row.id,
		teamId,
		kind: wholeStack ? "stack" : row.codec?.startsWith("image/") ? "photo" : "video",
		name:
			wholeStack || row.kind === "raw"
				? row.title
				: `${row.title} · v${row.versionNumber}${row.variant ? ` · ${row.variant}` : ""}`,
		userId: user.id,
		stackId: row.versionStackId,
	});

	const newHead = wholeStack
		? undefined
		: await db
				.select({ id: videos.id, projectId: videos.projectId })
				.from(videos)
				.where(and(eq(videos.versionStackId, row.versionStackId), isNull(videos.supersededById)))
				.get();

	signalVideosChanged(c, teamId, [...targets, ...(newHead ? [newHead] : [])]);
	if (teamId) {
		emitEvent(c, {
			type: "video.deleted",
			teamId,
			folderId: row.projectId,
			videoId: row.id,
			data: { previous, stack: wholeStack, videoIds, commentIds },
		});
	}
	return c.json(result);
});

// ---------------------------------------------------------------------------
// POST /videos/bulk-update

videosRoutes.post("/videos/bulk-update", async (c) => {
	const { db, user } = c.var;
	requireWrite(user);
	const { ids: given, patch } = await parseBody(c, bulkUpdateVideosBody);
	const ids = [...new Set(given)];

	const found = new Map<string, VideoRow>();
	for (const part of chunk(ids)) {
		for (const row of await db.select().from(videos).where(inArray(videos.id, part))) found.set(row.id, row);
	}
	const missing = ids.filter((id) => !found.has(id));
	if (missing.length > 0) {
		apiError(404, "not_found", `Video not found: ${missing[0]}.`, {
			hint: "Nothing was changed. Drop the missing ids and retry.",
			details: { missingIds: missing },
		});
	}
	const rows = ids.map((id) => found.get(id) as VideoRow);
	const teamId = await callerTeamId(db);
	const target = patch.folderId === undefined ? null : await destinationFolder(db, patch.folderId, teamId);
	// The team of each video's folder: videos only move within their team, and events need it.
	const folderTeams = new Map<string, string>();
	for (const part of chunk([...new Set(rows.map((r) => r.projectId))])) {
		const found = await db
			.select({ id: projects.id, teamId: projects.teamId })
			.from(projects)
			.where(inArray(projects.id, part));
		for (const f of found) folderTeams.set(f.id, f.teamId);
	}
	if (target && rows.some((r) => folderTeams.get(r.projectId) !== target.teamId)) {
		apiError(400, "invalid_folder", "Videos can't move to another team's folder.");
	}

	const fields: Partial<typeof videos.$inferInsert> = {};
	if (patch.title !== undefined) fields.title = patch.title;
	if (patch.description !== undefined) fields.description = patch.description;
	if (patch.workflowStatus !== undefined) fields.workflowStatus = patch.workflowStatus;

	const previousById = new Map<string, Record<string, unknown>>();
	const edited: string[] = [];
	const movedStacks = new Set<string>();
	for (const row of rows) {
		const previous: Record<string, unknown> = {};
		if (fields.title !== undefined && fields.title !== row.title) previous.title = row.title;
		if (fields.description !== undefined && fields.description !== row.description) {
			previous.description = row.description;
		}
		if (fields.workflowStatus !== undefined && fields.workflowStatus !== row.workflowStatus) {
			previous.workflowStatus = row.workflowStatus;
		}
		if (Object.keys(previous).length > 0) edited.push(row.id);
		if (target && target.id !== row.projectId) {
			previous.folderId = row.projectId;
			movedStacks.add(row.versionStackId);
		}
		if (Object.keys(previous).length > 0) previousById.set(row.id, previous);
	}

	const now = Date.now();
	const statements: BatchItem<"sqlite">[] = [];
	for (const part of chunk(edited)) {
		statements.push(
			db
				.update(videos)
				.set({ ...fields, updatedAt: now })
				.where(inArray(videos.id, part)),
		);
	}
	if (target) {
		for (const part of chunk([...movedStacks])) {
			statements.push(
				db
					.update(videos)
					.set({ projectId: target.id, updatedAt: now })
					.where(inArray(videos.versionStackId, part)),
			);
		}
	}
	await runBatch(db, statements);

	const after = new Map<string, VideoRow>();
	for (const part of chunk(ids)) {
		for (const row of await db.select().from(videos).where(inArray(videos.id, part))) after.set(row.id, row);
	}
	const updatedRows = ids.flatMap((id) => {
		const row = after.get(id);
		return row ? [row] : [];
	});
	const data = await hydrateVideos(db, updatedRows);
	for (const video of data) {
		const previous = previousById.get(video.id);
		const eventTeam = folderTeams.get(found.get(video.id)?.projectId ?? "");
		if (!previous || !eventTeam) continue;
		emitEvent(c, {
			type: "video.updated",
			teamId: eventTeam,
			folderId: video.folderId,
			videoId: video.id,
			data: { video, previous },
		});
	}
	const changed = (r: VideoRow) => previousById.has(r.id);
	signalVideosChanged(c, teamId, [...rows.filter(changed), ...updatedRows.filter(changed)]);
	return c.json({ data, nextCursor: null });
});
