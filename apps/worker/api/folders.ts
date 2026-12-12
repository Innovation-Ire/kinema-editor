// Folders (the `projects` table): list, create, read with expansions, whole
// subtree, rename/move, delete.
//
// Visibility: a key limited to some folders sees those and everything below
// them. Path parameters are checked by apps/worker/api/enforce.ts (outside = 404);
// lists, expansions and trees filter here, and a `parent` or `ancestor`
// outside the key's folders matches nothing. Paths are trimmed so the key
// never learns the names of folders above its own.
import { and, asc, desc, eq, inArray, isNull, ne, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { type Context, Hono } from "hono";
import {
	type Breadcrumb,
	createFolderBody,
	type DeleteResult,
	type Folder,
	type FolderExpanded,
	type FolderTree,
	type Storage,
	updateFolderBody,
	type VideoKind,
	type VideoSummary,
} from "#shared/contract.ts";
import {
	FOLDER_CHILDREN_CAP,
	FOLDER_GET_EXPAND,
	FOLDER_LIST_EXPAND,
	type FOLDER_SORTS,
	FOLDER_VIDEOS_CAP,
	TREE_FOLDER_CAP,
	TREE_VIDEO_CAP,
} from "#shared/operations/folders.ts";
import { currentTeam } from "../bootstrap.ts";
import type { Db, ProjectRow, VideoRow } from "../db/client.ts";
import { comments, projects, videoFiles, videos } from "../db/schema.ts";
import { rawRows, Wave } from "../db/wave.ts";
import { emitEvent } from "../events/emit.ts";
import { type AppEnv, apiError, newId, type Principal } from "../http.ts";
import { signalTeam } from "../rooms/signal.ts";
import { afterResponse, parseBody, requireWrite } from "./access.ts";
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
import {
	folderAncestorIdsSql,
	folderChainSql,
	folderSubtreeSql,
	likePattern,
	subtreeVideoIdsSql,
} from "./folder-scope.ts";
import {
	folderVisibilityCondition,
	principalAllowsKind,
	trimPath,
	type Viewer,
	videoVisibilityConditions,
	visibleProjectIds,
	visibleProjectIdsIn,
} from "./key-scope.ts";
import {
	breadcrumbsFromMap,
	type QueryRows,
	shapeVideoPage,
	toFolder,
	videoHydrationQueries,
} from "./mappers.ts";
import { hotRoute, type PlanInput, type Shape } from "./prefetch.ts";
import { moveToTrash } from "./trash.ts";
import { loadVideoFiles, storedBytes } from "./video-store.ts";
export const foldersRoutes = new Hono<AppEnv>();

type FolderSort = (typeof FOLDER_SORTS)[number];
type FolderCounts = NonNullable<FolderExpanded["counts"]>;

// ---------------------------------------------------------------------------
// Helpers (also used by apps/worker/api/search.ts)

/** Every folder in a team, by id (for breadcrumbs and trees in one query). */
export async function teamFolderMap(db: Db, teamId: string): Promise<Map<string, ProjectRow>> {
	const rows = await db.select().from(projects).where(eq(projects.teamId, teamId));
	return new Map(rows.map((row) => [row.id, row]));
}

/** The key's video-kind rule as a condition on `videos`; undefined when unlimited. */
function kindCondition(principal: Viewer): SQL | undefined {
	const kinds = principal.constraints?.videoKinds;
	return kinds ? inArray(videos.kind, kinds as VideoKind[]) : undefined;
}

/** Unresolved top-level comments on a `videos` row, as a correlated subquery. */
const unresolvedCount = sql<number>`(select count(*) from comments uc
	where uc.video_id = "videos"."id" and uc.resolved = 0 and uc.parent_id is null)`;

export function toSummary(row: VideoRow, unresolved: number): VideoSummary {
	return {
		id: row.id,
		folderId: row.projectId,
		kind: row.kind,
		title: row.title,
		status: row.status,
		workflowStatus: row.workflowStatus,
		stackId: row.versionStackId,
		versionNumber: row.versionNumber,
		variant: row.variant,
		durationSeconds: row.durationSeconds,
		unresolvedCommentCount: Number(unresolved),
		updatedAt: row.updatedAt,
	};
}

async function folderOr404(db: Db, folderId: string): Promise<ProjectRow> {
	const row = await db.select().from(projects).where(eq(projects.id, folderId)).get();
	if (!row) apiError(404, "not_found", "Folder not found.");
	return row;
}

/**
 * A folder and its ancestors, nearest first, by id alone (so it can go in the
 * folder's own batch; the id may be a scalar subquery). Depth capped at
 * MAX_BREADCRUMB_DEPTH (folder-scope.ts); a cycle repeats ids, which breadcrumbsFromChain cuts.
 */
export function folderChainQuery(db: Db, folderId: string | SQL) {
	return rawRows<{ id: string; name: string; depth: number }>(
		db,
		folderChainSql(folderId),
		["id", "name", "depth"],
		"depth",
	);
}

/** The same breadcrumbs as loadBreadcrumbs, from folderChainQuery's rows. */
export function breadcrumbsFromChain(
	row: ProjectRow,
	chain: readonly { id: string; name: string }[],
): Breadcrumb[] {
	const ancestors = chain.slice(1);
	// A cycle back to the folder itself ends the chain there, as loadBreadcrumbs does.
	const cut = ancestors.findIndex((a) => a.id === row.id);
	const kept = cut >= 0 ? ancestors.slice(0, cut) : ancestors;
	return [...kept.reverse().map((a) => ({ id: a.id, name: a.name })), { id: row.id, name: row.name }];
}

/** expand=videos: the folder's stack heads (cap + 1) and their shaping queries, for one batch. */
function folderHeadsQueries(db: Db, principal: Principal, folderId: string) {
	const where = and(eq(videos.projectId, folderId), isNull(videos.supersededById), kindCondition(principal));
	const order = [desc(videos.createdAt), desc(videos.id)];
	const ids = db
		.select({ id: videos.id })
		.from(videos)
		.where(where)
		.orderBy(...order)
		.limit(FOLDER_VIDEOS_CAP + 1);
	return [
		db
			.select()
			.from(videos)
			.where(where)
			.orderBy(...order)
			.limit(FOLDER_VIDEOS_CAP + 1),
		...videoHydrationQueries(db, ids),
	] as const;
}

/** A parent must exist and be in the same team. */
async function parentOr400(db: Db, teamId: string, parentId: string): Promise<ProjectRow> {
	const parent = await db.select().from(projects).where(eq(projects.id, parentId)).get();
	if (!parent || parent.teamId !== teamId) {
		apiError(400, "invalid_parent", "The parent folder doesn't exist.");
	}
	return parent;
}

/**
 * Direct subfolders, stack heads by kind, and open comments per folder, for
 * the folders `ids` names: a subquery (e.g. a page selecting only
 * `projects.id`) or a short list (D1 binds at most 100 parameters).
 * Shape with folderCountsFrom.
 */
function folderCountsQueries(db: Db, principal: Viewer, ids: SQLWrapper | string[]) {
	const kinds = kindCondition(principal);
	return [
		db
			.select({ id: projects.parentId, n: sql<number>`count(*)` })
			.from(projects)
			.where(inArray(projects.parentId, ids))
			.groupBy(projects.parentId),
		db
			.select({ id: videos.projectId, kind: videos.kind, n: sql<number>`count(*)` })
			.from(videos)
			.where(and(inArray(videos.projectId, ids), isNull(videos.supersededById), kinds))
			.groupBy(videos.projectId, videos.kind),
		db
			.select({ id: videos.projectId, n: sql<number>`count(*)` })
			.from(comments)
			.innerJoin(videos, eq(videos.id, comments.videoId))
			.where(
				and(inArray(videos.projectId, ids), eq(comments.resolved, false), isNull(comments.parentId), kinds),
			)
			.groupBy(videos.projectId),
	] as const;
}

/** folderCountsQueries' rows as counts for each of `ids` (zeros when a folder has none). */
function folderCountsFrom(
	ids: readonly string[],
	[subfolders, heads, open]: QueryRows<ReturnType<typeof folderCountsQueries>>,
): Map<string, FolderCounts> {
	const out = new Map<string, FolderCounts>(
		ids.map((id) => [id, { folders: 0, videos: 0, cuts: 0, rawClips: 0, openComments: 0 }]),
	);
	for (const row of subfolders) {
		const counts = row.id ? out.get(row.id) : undefined;
		if (counts) counts.folders = Number(row.n);
	}
	for (const row of heads) {
		const counts = out.get(row.id);
		if (!counts) continue;
		counts.videos += Number(row.n);
		if (row.kind === "cut") counts.cuts += Number(row.n);
		else counts.rawClips += Number(row.n);
	}
	for (const row of open) {
		const counts = out.get(row.id);
		if (counts) counts.openComments = Number(row.n);
	}
	return out;
}

/** Bytes of ready files in the folder and everything below it, for the kinds the key can see. */
function subtreeStorageQuery(db: Db, principal: Principal, rootId: string) {
	return db
		.select({
			source: sql<number>`coalesce(sum(case when ${videoFiles.role} = 'source' then ${videoFiles.sizeBytes} else 0 end), 0)`,
			proxy: sql<number>`coalesce(sum(case when ${videoFiles.role} = 'proxy' then ${videoFiles.sizeBytes} else 0 end), 0)`,
		})
		.from(videoFiles)
		.innerJoin(videos, eq(videos.id, videoFiles.videoId))
		.where(
			and(
				eq(videoFiles.status, "ready"),
				sql`${videos.projectId} in (${folderSubtreeSql(rootId)})`,
				kindCondition(principal),
			),
		);
}

/** subtreeStorageQuery's row as a Storage. */
function storageFrom(row: { source: number; proxy: number } | undefined): Storage {
	const sourceBytes = Number(row?.source ?? 0);
	const proxyBytes = Number(row?.proxy ?? 0);
	return { bytes: sourceBytes + proxyBytes, sourceBytes, proxyBytes };
}

function signalFolders(c: Context<AppEnv>, teamId: string, ids: Iterable<string | null>) {
	afterResponse(
		c,
		Promise.all(
			[...new Set(ids)].map((folderId) => signalTeam(c.env, teamId, { type: "folder.changed", folderId })),
		),
	);
}

// ---------------------------------------------------------------------------
// GET /folders

const SORT_ORDER: Record<FolderSort, SQL[]> = {
	name: [asc(projects.name), asc(projects.id)],
	"-name": [desc(projects.name), desc(projects.id)],
	created: [asc(projects.createdAt), asc(projects.id)],
	"-created": [desc(projects.createdAt), desc(projects.id)],
	updated: [asc(projects.updatedAt), asc(projects.id)],
	"-updated": [desc(projects.updatedAt), desc(projects.id)],
};

type ListQuery = {
	parent?: string;
	ancestor?: string;
	q?: string;
	sort: FolderSort;
	expand?: string;
	limit: number;
	cursor?: string;
};

// A hot route (apps/worker/api/prefetch.ts): for an unconstrained caller the page
// and its expansions can ride in the auth batch.
foldersRoutes.get(
	"/folders",
	hotRoute("folders.list", {
		plan: planFolderList,
	}),
);

async function planFolderList(
	c: Context<AppEnv>,
	wave: Wave,
	{ db, viewer: principal, teamId: teamIdOf }: PlanInput,
): Promise<Shape> {
	const query = parseQuery(c, operationQuery("folders.list")) as ListQuery;
	const expand = parseExpand(query.expand, FOLDER_LIST_EXPAND);
	const limit = query.limit;
	const offset = cursorOffset(query.cursor);
	const empty = () => c.json({ data: [], nextCursor: null });

	const teamId = await teamIdOf();
	// A folder rule needs reads first; a prefetch's viewer has none.
	const visible = await visibleProjectIds(db, principal);
	const conditions: (SQL | undefined)[] = [
		eq(projects.teamId, teamId),
		folderVisibilityCondition(principal) ?? undefined,
	];

	const parent = query.parent ?? (query.ancestor || query.q ? undefined : "root");
	if (parent === "root") {
		const keyFolders = principal.constraints?.folderIds;
		if (visible && keyFolders) {
			// A folder-limited key's top level is its own folders (the highest ones, if they nest).
			const own = await db
				.select({ id: projects.id, parentId: projects.parentId })
				.from(projects)
				.where(inArray(projects.id, keyFolders));
			const roots = own.filter((p) => !p.parentId || !visible.has(p.parentId)).map((p) => p.id);
			if (roots.length === 0) return empty;
			conditions.push(inArray(projects.id, roots));
		} else {
			conditions.push(isNull(projects.parentId));
		}
	} else if (parent !== undefined) {
		if (visible && !visible.has(parent)) return empty;
		conditions.push(eq(projects.parentId, parent));
	}
	if (query.ancestor) {
		if (visible && !visible.has(query.ancestor)) return empty;
		conditions.push(
			sql`${projects.id} in (${folderSubtreeSql(query.ancestor)})`,
			ne(projects.id, query.ancestor),
		);
	}
	if (query.q) {
		conditions.push(sql`${projects.name} like ${likePattern(query.q)} escape '\\'`);
	}

	// The page, the team's folders (expand=path) and the page's counts (keyed
	// by the page query itself) in one batch.
	const where = and(...conditions);
	const order = SORT_ORDER[query.sort];
	const rows = wave.add(
		db
			.select()
			.from(projects)
			.where(where)
			.orderBy(...order)
			.limit(limit + 1)
			.offset(offset),
	);
	const teamRows = expand.has("path")
		? wave.add(db.select().from(projects).where(eq(projects.teamId, teamId)))
		: null;
	const pageIds = db
		.select({ id: projects.id })
		.from(projects)
		.where(where)
		.orderBy(...order)
		.limit(limit)
		.offset(offset);
	const countRows = expand.has("counts") ? wave.addAll(folderCountsQueries(db, principal, pageIds)) : null;
	return () => {
		const page = offsetPage(rows(), limit, offset);
		const byId = teamRows ? new Map(teamRows().map((row) => [row.id, row])) : null;
		const counts = countRows
			? folderCountsFrom(
					page.data.map((r) => r.id),
					countRows(),
				)
			: null;
		const data = page.data.map((row): FolderExpanded => {
			const folder: FolderExpanded = toFolder(row, visible);
			if (byId) folder.path = trimPath(breadcrumbsFromMap(byId, row.id), visible);
			const count = counts?.get(row.id);
			if (count) folder.counts = count;
			return folder;
		});
		return c.json({ data, nextCursor: page.nextCursor });
	};
}

// ---------------------------------------------------------------------------
// POST /folders

foldersRoutes.post("/folders", async (c) => {
	const db = c.get("db");
	requireWrite(c.get("user"));
	const body = await parseBody(c, createFolderBody);
	const team = await currentTeam(db);
	const parentId = body.parentId ?? null;
	if (parentId) await parentOr400(db, team.id, parentId);

	const now = Date.now();
	const row = await db
		.insert(projects)
		.values({
			id: newId(),
			teamId: team.id,
			parentId,
			name: body.name,
			description: body.description ?? null,
			createdAt: now,
			updatedAt: now,
		})
		.returning()
		.get();
	const folder = toFolder(row);
	signalFolders(c, team.id, [parentId]);
	emitEvent(c, { type: "folder.created", teamId: team.id, folderId: row.id, data: { folder } });
	setEtag(c, folder.etag);
	return c.json({ folder }, 201);
});

// ---------------------------------------------------------------------------
// GET /folders/:folderId

foldersRoutes.get("/folders/:folderId", async (c) => {
	const db = c.get("db");
	const principal = c.get("principal");
	const query = parseQuery(c, operationQuery("folders.get")) as { expand?: string };
	const expand = parseExpand(query.expand, FOLDER_GET_EXPAND);
	const folderId = c.req.param("folderId");
	// The folder, the key's visible folders and every expansion are keyed by
	// the id alone, so they go in one batch: one round trip, one D1 request.
	const wave = new Wave(db);
	const found = wave.add(db.select().from(projects).where(eq(projects.id, folderId)).limit(1));
	const visibleSet = visibleProjectIdsIn(wave, db, principal);
	const chain = expand.has("path") ? wave.add(folderChainQuery(db, folderId)) : null;
	const children = expand.has("children")
		? wave.add(
				db
					.select()
					.from(projects)
					.where(eq(projects.parentId, folderId))
					.orderBy(asc(projects.name), asc(projects.id))
					.limit(FOLDER_CHILDREN_CAP + 1),
			)
		: null;
	const heads = expand.has("videos") ? wave.addAll(folderHeadsQueries(db, principal, folderId)) : null;
	const counts = expand.has("counts") ? wave.addAll(folderCountsQueries(db, principal, [folderId])) : null;
	const storage = expand.has("storage") ? wave.add(subtreeStorageQuery(db, principal, folderId)) : null;
	await wave.run();
	const row = found()[0];
	if (!row) apiError(404, "not_found", "Folder not found.");
	const visible = visibleSet();
	const folder: FolderExpanded = toFolder(row, visible);
	if (chain) folder.path = trimPath(breadcrumbsFromChain(row, chain()), visible);
	if (children)
		folder.children = inline(
			children().map((child) => toFolder(child, visible)),
			FOLDER_CHILDREN_CAP,
		);
	if (heads) {
		const [rows, files, countRows, uploaders] = heads();
		const page = inline(rows, FOLDER_VIDEOS_CAP);
		folder.videos = {
			data: shapeVideoPage(page.data, files, countRows, uploaders),
			truncated: page.truncated,
		};
	}
	const count = counts ? folderCountsFrom([row.id], counts()).get(row.id) : undefined;
	if (count) folder.counts = count;
	if (storage) folder.storage = storageFrom(storage()[0]);
	setEtag(c, folder.etag);
	return c.json({ folder });
});

// ---------------------------------------------------------------------------
// GET /folders/:folderId/tree

foldersRoutes.get("/folders/:folderId/tree", async (c) => {
	const db = c.get("db");
	const principal = c.get("principal");
	const folderId = c.req.param("folderId");
	// The folder, its team's folders, the subtree's videos and the key's
	// visible folders don't depend on each other: one batch.
	const wave = new Wave(db);
	const found = wave.add(db.select().from(projects).where(eq(projects.id, folderId)).limit(1));
	const teamFolders = wave.add(
		db
			.select()
			.from(projects)
			.where(eq(projects.teamId, sql`(select team_id from projects where id = ${folderId})`)),
	);
	const subtreeVideos = wave.add(
		db
			.select({ video: videos, unresolved: unresolvedCount })
			.from(videos)
			.where(
				and(
					sql`${videos.projectId} in (${folderSubtreeSql(folderId)})`,
					isNull(videos.supersededById),
					...videoVisibilityConditions(principal),
				),
			)
			.orderBy(desc(videos.createdAt), desc(videos.id))
			.limit(TREE_VIDEO_CAP + 1),
	);
	const visibleSet = visibleProjectIdsIn(wave, db, principal);
	await wave.run();
	const row = found()[0];
	if (!row) apiError(404, "not_found", "Folder not found.");
	const teamRows = teamFolders();
	const videoRows = subtreeVideos();
	const visible = visibleSet();

	// Walk the team's folders in memory: breadth first, so parents come before
	// children, each level by name. `seen` guards against a cycle in bad data.
	const byId = new Map(teamRows.map((r) => [r.id, r]));
	const childrenOf = new Map<string, ProjectRow[]>();
	for (const folder of byId.values()) {
		if (!folder.parentId) continue;
		const list = childrenOf.get(folder.parentId) ?? [];
		list.push(folder);
		childrenOf.set(folder.parentId, list);
	}
	const byName = (a: ProjectRow, b: ProjectRow) =>
		a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
	const folders: FolderTree["folders"] = [];
	const seen = new Set([row.id]);
	let level = [row];
	let depth = 0;
	let truncated = false;
	while (level.length > 0 && !truncated) {
		depth++;
		const next: ProjectRow[] = [];
		for (const parent of level) {
			for (const child of (childrenOf.get(parent.id) ?? []).sort(byName)) {
				if (seen.has(child.id)) continue;
				seen.add(child.id);
				if (folders.length === TREE_FOLDER_CAP) {
					truncated = true;
					break;
				}
				folders.push({ ...toFolder(child, visible), depth });
				next.push(child);
			}
			if (truncated) break;
		}
		level = next;
	}

	if (videoRows.length > TREE_VIDEO_CAP) truncated = true;

	return c.json({
		folder: toFolder(row, visible),
		folders,
		videos: videoRows.slice(0, TREE_VIDEO_CAP).map((r) => toSummary(r.video, r.unresolved)),
		truncated,
	} satisfies FolderTree);
});

// ---------------------------------------------------------------------------
// PATCH /folders/:folderId

foldersRoutes.patch("/folders/:folderId", async (c) => {
	const db = c.get("db");
	requireWrite(c.get("user"));
	const project = await folderOr404(db, c.req.param("folderId"));
	checkIfMatch(c, etagOf(project.updatedAt));
	const body = await parseBody(c, updateFolderBody);

	const fields: Partial<typeof projects.$inferInsert> = {};
	if (body.name !== undefined && body.name !== project.name) fields.name = body.name;
	if (body.description !== undefined && body.description !== project.description) {
		fields.description = body.description;
	}
	if (body.parentId !== undefined && body.parentId !== project.parentId) {
		fields.parentId = body.parentId;
	}

	const visible = await visibleProjectIds(db, c.get("principal"));
	if (Object.keys(fields).length === 0) {
		const folder = toFolder(project, visible);
		setEtag(c, folder.etag);
		return c.json({ folder });
	}

	// Check the parent and cycle in the UPDATE itself so concurrent moves
	// cannot invalidate an earlier walk. A failed guard is diagnosed below.
	const newParentId = fields.parentId;
	const moveGuard =
		typeof newParentId === "string"
			? sql`exists (select 1 from projects np where np.id = ${newParentId} and np.team_id = ${project.teamId})
				and ${project.id} not in (${folderAncestorIdsSql(newParentId)})`
			: undefined;
	const ifMatch = c.req.header("if-match");
	const unchanged = ifMatch ? eq(projects.updatedAt, project.updatedAt) : undefined;
	const row = await db
		.update(projects)
		.set({ ...fields, updatedAt: Math.max(Date.now(), project.updatedAt + 1) })
		.where(and(eq(projects.id, project.id), moveGuard, unchanged))
		.returning()
		.get();
	if (!row) {
		const now = await folderOr404(db, project.id);
		if (ifMatch) checkIfMatch(c, etagOf(now.updatedAt));
		if (typeof newParentId === "string") await parentOr400(db, project.teamId, newParentId);
		apiError(409, "cycle", "A folder can't move inside itself.");
	}

	signalFolders(c, project.teamId, [
		project.id,
		project.parentId,
		...(fields.parentId !== undefined ? [fields.parentId] : []),
	]);
	const folder = toFolder(row);
	emitEvent(c, {
		type: "folder.updated",
		teamId: project.teamId,
		folderId: row.id,
		data: {
			folder,
			previous: { name: project.name, description: project.description, parentId: project.parentId },
		},
	});
	setEtag(c, folder.etag);
	return c.json({ folder: toFolder(row, visible) });
});

// ---------------------------------------------------------------------------
// DELETE /folders/:folderId

foldersRoutes.delete("/folders/:folderId", async (c) => {
	const db = c.get("db");
	requireWrite(c.get("user"));
	const dryRun = isDryRun(c);
	const principal = c.get("principal");
	const project = await folderOr404(db, c.req.param("folderId"));

	// Read what the delete covers (and what needs R2/Mux cleanup afterwards).
	const [folderRows, videoRows, commentRows] = await Promise.all([
		db.all<{ id: string }>(folderSubtreeSql(project.id)),
		db
			.select()
			.from(videos)
			.where(sql`${videos.projectId} in (${folderSubtreeSql(project.id)})`)
			.orderBy(asc(videos.createdAt), asc(videos.id)),
		db
			.select({ id: comments.id })
			.from(comments)
			.where(sql`${comments.videoId} in (${subtreeVideoIdsSql(project.id)})`)
			.orderBy(asc(comments.createdAt), asc(comments.id)),
	]);
	const hidden = videoRows.find((v) => !principalAllowsKind(principal, v.kind));
	if (hidden) {
		apiError(
			403,
			"outside_key_constraints",
			`This API key can't delete a folder that holds ${hidden.kind === "raw" ? "raw clips" : "cuts"}.`,
		);
	}
	const files = await loadVideoFiles(
		db,
		videoRows.map((v) => v.id),
	);
	const result = (deleted: boolean): DeleteResult => ({
		id: project.id,
		dryRun: !deleted,
		deleted,
		removes: {
			folders: folderRows.length,
			videos: videoRows.length,
			comments: commentRows.length,
			files: files.filter((f) => f.key !== null).length,
			bytes: storedBytes(files),
		},
		folderIds: folderRows.map((r) => r.id),
		videoIds: videoRows.map((v) => v.id),
		commentIds: commentRows.map((r) => r.id),
	});
	if (dryRun) return c.json(result(false));

	await moveToTrash(c.env, {
		rootId: project.id,
		kind: "folder",
		teamId: project.teamId,
		name: project.name,
		userId: c.var.user.id,
	});
	signalFolders(c, project.teamId, [project.id, project.parentId]);
	// The folder is gone, so the event is filed under its parent (team-level for a top-level folder).
	const folder: Folder = toFolder(project);
	emitEvent(c, {
		type: "folder.deleted",
		teamId: project.teamId,
		folderId: project.parentId,
		data: { previous: { ...folder, videoIds: videoRows.map((v) => v.id) } },
	});
	return c.json(result(true));
});
