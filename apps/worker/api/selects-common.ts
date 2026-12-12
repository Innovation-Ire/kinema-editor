// What the selects, stringouts and collections routes share
// (apps/worker/api/selects.ts, stringouts.ts and collections.ts): the columns a
// select needs from its video, visibility tests for videos and for
// containers (stringouts and collections), the containers' list filters,
// sort orders and PATCH fields, creators, select shaping (stringouts inline
// their selects) and team-level events.
//
// Visibility: a select is visible when its video is (folder and kind rules,
// key-scope.ts). Stringouts and collections are filed in a folder or at team
// level (projectId null), like folders: a folder-limited key sees only those
// filed inside its folders. Inside them, items and members on videos the
// caller can't see are left out and counted, never shown.
import { asc, desc, eq, inArray, type SQL, sql } from "drizzle-orm";
import type { Context } from "hono";
import type { VideoKind } from "#shared/contract.ts";
import type { Select, STRINGOUT_SORTS } from "#shared/schemas/selects.ts";
import { formatFullTimecode } from "#shared/timecode.ts";
import { currentTeam } from "../bootstrap.ts";
import type { Db, UserRow, VideoRow } from "../db/client.ts";
import type { collections, selects, stringouts } from "../db/schema/selects.ts";
import { projects, videos } from "../db/schema.ts";
import { type EmitEventInput, emitEvent } from "../events/emit.ts";
import { type AppEnv, apiError, type Principal } from "../http.ts";
import { chunk } from "./access.ts";
import { etagOf } from "./conventions.ts";
import { folderSubtreeSql, likePattern, visibleFoldersSql } from "./folder-scope.ts";
import { principalAllowsKind, visibleProjectIds } from "./key-scope.ts";
import { loadKeyNames, loadUsersById, toUserSummary } from "./mappers.ts";

export type SelectRow = typeof selects.$inferSelect;
export type StringoutRow = typeof stringouts.$inferSelect;

/** What a select needs from its video. */
export type SelectVideo = Pick<
	VideoRow,
	"id" | "versionStackId" | "projectId" | "kind" | "frameRate" | "durationSeconds" | "title"
>;

export const SELECT_VIDEO_COLUMNS = {
	id: videos.id,
	versionStackId: videos.versionStackId,
	projectId: videos.projectId,
	kind: videos.kind,
	frameRate: videos.frameRate,
	durationSeconds: videos.durationSeconds,
	title: videos.title,
};

// ---------------------------------------------------------------------------
// Small helpers

export function principalKeyId(c: Context<AppEnv>): string | null {
	return c.var.principal.key?.id ?? null;
}

/** A visibility test for loaded video rows: the key's folders (and below) and kinds. */
export async function videoVisibility(
	db: Db,
	principal: Principal,
): Promise<(video: { projectId: string; kind: VideoKind }) => boolean> {
	const folders = await visibleProjectIds(db, principal);
	return (video) => (!folders || folders.has(video.projectId)) && principalAllowsKind(principal, video.kind);
}

// ---------------------------------------------------------------------------
// Containers (stringouts and collections): list filters, sort orders, PATCH fields

type ContainerTable = typeof stringouts | typeof collections;

/**
 * The list filters GET /stringouts and GET /collections share: the team,
 * inside the key's folders (team level excluded), folder, ancestor, text in
 * the name or description, and creator.
 */
export function containerListConditions(
	table: ContainerTable,
	teamId: string,
	principal: Principal,
	query: { folder?: string; ancestor?: string; q?: string; createdBy?: string },
): SQL[] {
	const conditions: SQL[] = [eq(table.teamId, teamId)];
	const folders = visibleFoldersSql(principal);
	if (folders) conditions.push(sql`${table.projectId} in (${folders})`);
	if (query.folder) conditions.push(eq(table.projectId, query.folder));
	if (query.ancestor) conditions.push(sql`${table.projectId} in (${folderSubtreeSql(query.ancestor)})`);
	if (query.q) {
		const pattern = likePattern(query.q);
		conditions.push(
			sql`(${table.name} like ${pattern} escape '\\' or coalesce(${table.description}, '') like ${pattern} escape '\\')`,
		);
	}
	if (query.createdBy) {
		conditions.push(eq(table.createdById, query.createdBy === "me" ? principal.user.id : query.createdBy));
	}
	return conditions;
}

/** Their sort orders, each ending on the id so pages are stable. */
export function containerOrder(table: ContainerTable, sort: (typeof STRINGOUT_SORTS)[number]): SQL[] {
	return {
		"-updated": [desc(table.updatedAt), desc(table.id)],
		updated: [asc(table.updatedAt), asc(table.id)],
		"-created": [desc(table.createdAt), desc(table.id)],
		created: [asc(table.createdAt), asc(table.id)],
		name: [asc(sql`${table.name} collate nocase`), asc(table.id)],
	}[sort];
}

type ContainerFields = { name: string; description: string | null; projectId: string | null };

/**
 * The name, description and folder a container PATCH changes, and their
 * previous values for the event (the folder as `folderId`). A new folder
 * must exist in the team.
 */
export async function containerPatch(
	db: Db,
	current: ContainerFields & { teamId: string },
	body: { name?: string; description?: string | null; folderId?: string | null },
): Promise<{ fields: Partial<ContainerFields>; previous: Record<string, unknown> }> {
	const fields: Partial<ContainerFields> = {};
	const previous: Record<string, unknown> = {};
	if (body.name !== undefined && body.name !== current.name) {
		fields.name = body.name;
		previous.name = current.name;
	}
	if (body.description !== undefined && body.description !== current.description) {
		fields.description = body.description;
		previous.description = current.description;
	}
	if (body.folderId !== undefined && body.folderId !== current.projectId) {
		await checkFolder(db, body.folderId, current.teamId);
		fields.projectId = body.folderId;
		previous.folderId = current.projectId;
	}
	return { fields, previous };
}

/** A folder named in a body: must exist in the team (400 invalid_folder). null passes. */
export async function checkFolder(
	db: Db,
	folderId: string | null | undefined,
	teamId: string,
): Promise<void> {
	if (!folderId) return;
	const folder = await db
		.select({ teamId: projects.teamId })
		.from(projects)
		.where(eq(projects.id, folderId))
		.get();
	if (!folder || folder.teamId !== teamId) {
		apiError(400, "invalid_folder", "The folder doesn't exist.", { details: { folderId } });
	}
}

/** Creators and key names for "createdBy". */
export async function creators(
	db: Db,
	rows: readonly { createdById: string; createdByKeyId: string | null }[],
): Promise<(row: { createdById: string; createdByKeyId: string | null }) => Select["createdBy"]> {
	const [users, keyNames] = await Promise.all([
		loadUsersById(
			db,
			rows.map((r) => r.createdById),
		),
		loadKeyNames(
			db,
			rows.flatMap((r) => (r.createdByKeyId ? [r.createdByKeyId] : [])),
		),
	]);
	return (row) => ({
		...toUserSummary(users.get(row.createdById) as UserRow | undefined),
		via: row.createdByKeyId
			? { keyId: row.createdByKeyId, keyName: keyNames.get(row.createdByKeyId) ?? null }
			: null,
	});
}

export async function loadSelectVideos(db: Db, ids: readonly string[]): Promise<Map<string, SelectVideo>> {
	const out = new Map<string, SelectVideo>();
	for (const part of chunk([...new Set(ids)])) {
		for (const row of await db.select(SELECT_VIDEO_COLUMNS).from(videos).where(inArray(videos.id, part))) {
			out.set(row.id, row);
		}
	}
	return out;
}

// ---------------------------------------------------------------------------
// Selects: shaping

function toSelect(row: SelectRow, video: SelectVideo, createdBy: Select["createdBy"]): Select {
	return {
		id: row.id,
		videoId: row.videoId,
		stackId: video.versionStackId,
		folderId: video.projectId,
		videoKind: video.kind,
		start: row.startSeconds,
		end: row.endSeconds,
		durationSeconds: Math.round((row.endSeconds - row.startSeconds) * 1e6) / 1e6,
		startTimecode: formatFullTimecode(row.startSeconds, video.frameRate),
		endTimecode: formatFullTimecode(row.endSeconds, video.frameRate),
		name: row.name,
		note: row.note,
		tags: row.tags,
		color: (row.color as Select["color"]) ?? null,
		createdBy,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
		etag: etagOf(row.updatedAt),
	};
}

/** Shape rows (keeps order); rows whose video is gone are dropped. */
export async function hydrateSelects(
	db: Db,
	rows: readonly SelectRow[],
	known: ReadonlyMap<string, SelectVideo> = new Map(),
	knownCreators?: ReadonlyMap<string, Select["createdBy"]>,
): Promise<Select[]> {
	if (rows.length === 0) return [];
	const byVideo = new Map(known);
	const missing = rows.map((r) => r.videoId).filter((id) => !byVideo.has(id));
	const needCreators = !knownCreators || rows.some((r) => !knownCreators.has(r.id));
	const [videoRows, loaded] = await Promise.all([
		loadSelectVideos(db, missing),
		needCreators ? creators(db, rows) : null,
	]);
	for (const [id, video] of videoRows) byVideo.set(id, video);
	const by = (row: SelectRow): Select["createdBy"] =>
		knownCreators?.get(row.id) ?? (loaded as NonNullable<typeof loaded>)(row);
	return rows.flatMap((row) => {
		const video = byVideo.get(row.videoId);
		return video ? [toSelect(row, video, by(row))] : [];
	});
}

// ---------------------------------------------------------------------------
// Events

export async function emitWithTeam(
	c: Context<AppEnv>,
	type: EmitEventInput["type"],
	folderId: string | null,
	data: EmitEventInput["data"],
): Promise<void> {
	const team = await currentTeam(c.var.db);
	emitEvent(c, { type, teamId: team.id, folderId, data });
}
