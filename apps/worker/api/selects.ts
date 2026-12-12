// Selects: named ranges of a video. Stringouts are in apps/worker/api/stringouts.ts
// and collections in apps/worker/api/collections.ts; what the three share is in
// selects-common.ts. Registry entries: shared/operations/selects.ts; schemas:
// shared/schemas/selects.ts; tables: apps/worker/db/schema/selects.ts.
//
// Visibility: a select is visible when its video is (folder and kind rules,
// key-scope.ts). Deleting one takes it out of every stringout, visible or not.
import { and, asc, desc, eq, gt, inArray, type SQL, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { Context } from "hono";
import { Hono } from "hono";
import type { z } from "zod";
import type { FolderRef, ListResponse } from "#shared/contract.ts";
import { splitList } from "#shared/query.ts";
import {
	type BulkSelectsResult,
	bulkSelectsBody,
	createSelectBody,
	type listSelectsQuery,
	SELECT_EXPANDS,
	type Select,
	type SelectDeleteResult,
	type SelectExpand,
	type SelectExpanded,
	updateSelectBody,
} from "#shared/schemas/selects.ts";
import { formatFullTimecode, needsFrameRate, parseTimecode, timecodeProblem } from "#shared/timecode.ts";
import { currentTeam } from "../bootstrap.ts";
import type { Db, ProjectRow, VideoRow } from "../db/client.ts";
import { selects, stringoutItems, stringouts } from "../db/schema/selects.ts";
import { projects, videos } from "../db/schema.ts";
import { type EmitEventInput, emitEvent } from "../events/emit.ts";
import { type AppEnv, apiError, newId, type Principal } from "../http.ts";
import { chunk, parseBody, requireWrite, runBatch } from "./access.ts";
import {
	checkIfMatch,
	cursorOffset,
	etagOf,
	isDryRun,
	offsetPage,
	operationQuery,
	parseExpand,
	parseQuery,
	setEtag,
} from "./conventions.ts";
import { folderSubtreeSql, likePattern } from "./folder-scope.ts";
import { trimPath, videoVisibilityConditions, visibleProjectIds } from "./key-scope.ts";
import { breadcrumbsFromMap, hydrateVideos, toVideoSummary } from "./mappers.ts";
import {
	hydrateSelects,
	loadSelectVideos,
	principalKeyId,
	SELECT_VIDEO_COLUMNS,
	type SelectRow,
	type SelectVideo,
	type StringoutRow,
} from "./selects-common.ts";
import { emitStringout, shapeStringouts } from "./stringouts.ts";
import { folderTeamId } from "./video-store.ts";

export const selectsRoutes = new Hono<AppEnv>();

/** selects bind 12 parameters a row; D1 allows 100 per statement. */
const SELECT_ROWS_PER_STATEMENT = 8;

// ---------------------------------------------------------------------------
// Small helpers

/** Trimmed tags, duplicates (ignoring case) dropped, first spelling kept. */
function normalizeTags(tags: readonly string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const tag of tags) {
		const key = tag.trim().toLowerCase();
		if (!key || seen.has(key)) continue;
		seen.add(key);
		out.push(tag.trim());
	}
	return out;
}

// ---------------------------------------------------------------------------
// Selects: shaping

async function folderRefs(
	db: Db,
	principal: Principal,
	folderIds: readonly string[],
): Promise<Map<string, FolderRef>> {
	const out = new Map<string, FolderRef>();
	if (folderIds.length === 0) return out;
	const team = await currentTeam(db);
	const all = await db.select().from(projects).where(eq(projects.teamId, team.id));
	const byId = new Map<string, ProjectRow>(all.map((p) => [p.id, p]));
	const visible = await visibleProjectIds(db, principal);
	for (const id of new Set(folderIds)) {
		const folder = byId.get(id);
		if (folder) out.set(id, { id, name: folder.name, path: trimPath(breadcrumbsFromMap(byId, id), visible) });
	}
	return out;
}

/** Adds video and folder, as `expand` asks. Callers only pass selects the principal can see. */
async function expandSelects(
	db: Db,
	principal: Principal,
	shaped: readonly Select[],
	expand: ReadonlySet<SelectExpand>,
): Promise<SelectExpanded[]> {
	const out: SelectExpanded[] = shaped.map((s) => ({ ...s }));
	if (expand.has("video") && out.length > 0) {
		const rows: VideoRow[] = [];
		for (const part of chunk([...new Set(out.map((s) => s.videoId))])) {
			rows.push(...(await db.select().from(videos).where(inArray(videos.id, part))));
		}
		const summaries = new Map((await hydrateVideos(db, rows)).map((v) => [v.id, toVideoSummary(v)]));
		for (const s of out) {
			const video = summaries.get(s.videoId);
			if (video) s.video = video;
		}
	}
	if (expand.has("folder")) {
		const refs = await folderRefs(
			db,
			principal,
			out.map((s) => s.folderId),
		);
		for (const s of out) {
			const ref = refs.get(s.folderId);
			if (ref) s.folder = ref;
		}
	}
	return out;
}

// ---------------------------------------------------------------------------
// Selects: validation

type TimeInput = number | string;

function resolveTime(value: TimeInput, video: SelectVideo, field: string, where: string): number {
	if (typeof value === "number") return value;
	const parsed = parseTimecode(value, video.frameRate);
	if (!parsed.ok) {
		const frames = needsFrameRate(value);
		apiError(
			400,
			"invalid_timecode",
			`${where}${field}: timecode "${value}" can't be used: ${timecodeProblem(parsed.error)}.`,
			{
				...(frames ? { hint: "Send seconds, or a timecode with milliseconds like 00:01:02.500." } : {}),
				details: { field, timecode: value, frameRate: video.frameRate },
			},
		);
	}
	return parsed.seconds;
}

/** 0 <= start < end <= duration (when the duration is known). 400 invalid_body otherwise. */
function checkRange(start: number, end: number, video: SelectVideo, where: string): void {
	const hint = "Keep 0 <= start < end <= durationSeconds.";
	if (!(start >= 0))
		apiError(400, "invalid_body", `${where}start (${start}) must not be negative.`, { hint });
	if (!(end > start)) {
		apiError(400, "invalid_body", `${where}end (${end}) must be after start (${start}).`, {
			hint,
			details: { start, end },
		});
	}
	const duration = video.durationSeconds;
	if (duration !== null && duration > 0 && end > duration + 1e-6) {
		apiError(
			400,
			"invalid_body",
			`${where}end (${end}) is past the end of the video (${duration} seconds).`,
			{
				hint,
				details: { start, end, durationSeconds: duration },
			},
		);
	}
}

type CreateBody = z.output<typeof createSelectBody>;

function newSelectRow(
	body: CreateBody,
	video: SelectVideo,
	userId: string,
	keyId: string | null,
	now: number,
	where = "",
): SelectRow {
	const start = resolveTime(body.start, video, "start", where);
	const end = resolveTime(body.end, video, "end", where);
	checkRange(start, end, video, where);
	return {
		id: newId(),
		videoId: video.id,
		startSeconds: start,
		endSeconds: end,
		name: body.name ?? `${video.title} ${formatFullTimecode(start, video.frameRate)}`,
		note: body.note ?? null,
		tags: normalizeTags(body.tags ?? []),
		color: body.color ?? null,
		createdById: userId,
		createdByKeyId: keyId,
		createdAt: now,
		updatedAt: now,
	};
}

/** Emits a select event in the video's folder (team looked up once per folder). */
function selectEmitter(c: Context<AppEnv>) {
	const teams = new Map<string, Promise<string | null>>();
	return async (video: SelectVideo, type: EmitEventInput["type"], data: EmitEventInput["data"]) => {
		let team = teams.get(video.projectId);
		if (!team) {
			team = folderTeamId(c.var.db, video.projectId);
			teams.set(video.projectId, team);
		}
		const teamId = await team;
		if (!teamId) return;
		emitEvent(c, { type, teamId, folderId: video.projectId, videoId: video.id, data });
	};
}

/** The select (404 when missing or its video is gone). Constraints were checked by enforce.ts. */
async function getSelectOr404(db: Db, id: string): Promise<{ row: SelectRow; video: SelectVideo }> {
	const found = await db
		.select({ row: selects, video: SELECT_VIDEO_COLUMNS })
		.from(selects)
		.innerJoin(videos, eq(videos.id, selects.videoId))
		.where(eq(selects.id, id))
		.get();
	if (!found) apiError(404, "not_found", "Select not found.");
	return found;
}

// ---------------------------------------------------------------------------
// GET /selects

selectsRoutes.get("/selects", async (c) => {
	const { db, principal } = c.var;
	const query = parseQuery(c, operationQuery("selects.list")) as z.output<typeof listSelectsQuery>;
	const expand = parseExpand(query.expand, SELECT_EXPANDS);
	const offset = cursorOffset(query.cursor);
	const ids = splitList(query.ids);
	if (ids.length > 100) apiError(400, "invalid_query", "ids: at most 100 ids.");

	// Visibility through the video: a folder- or kind-limited key never sees
	// outside, whatever video, stack, folder or ancestor the filters name.
	const conditions: SQL[] = [...videoVisibilityConditions(principal)];
	if (query.video) conditions.push(eq(selects.videoId, query.video));
	if (query.stack) {
		conditions.push(
			sql`${videos.versionStackId} = coalesce((select s.version_stack_id from videos s where s.id = ${query.stack}), ${query.stack})`,
		);
	}
	if (query.folder) conditions.push(eq(videos.projectId, query.folder));
	if (query.ancestor) conditions.push(sql`${videos.projectId} in (${folderSubtreeSql(query.ancestor)})`);
	const tags = splitList(query.tag).map((t) => t.toLowerCase());
	if (tags.length > 0) {
		conditions.push(
			sql`exists (select 1 from json_each(${selects.tags}) t where lower(t.value) in (select value from json_each(${JSON.stringify(tags)})))`,
		);
	}
	if (query.q) {
		const pattern = likePattern(query.q);
		conditions.push(
			sql`(${selects.name} like ${pattern} escape '\\' or coalesce(${selects.note}, '') like ${pattern} escape '\\'
				or exists (select 1 from json_each(${selects.tags}) t where t.value like ${pattern} escape '\\'))`,
		);
	}
	if (query.createdBy) {
		conditions.push(eq(selects.createdById, query.createdBy === "me" ? principal.user.id : query.createdBy));
	}
	if (query.kind) conditions.push(eq(videos.kind, query.kind));
	if (query.color) conditions.push(eq(selects.color, query.color));
	if (ids.length > 0) conditions.push(inArray(selects.id, ids));
	if (query.updatedAfter !== undefined) conditions.push(gt(selects.updatedAt, query.updatedAfter));

	const order = {
		"-created": [desc(selects.createdAt), desc(selects.id)],
		created: [asc(selects.createdAt), asc(selects.id)],
		time: [asc(videos.id), asc(selects.startSeconds), asc(selects.endSeconds), asc(selects.id)],
		name: [asc(sql`${selects.name} collate nocase`), asc(selects.id)],
	}[query.sort];

	const rows = await db
		.select({ row: selects, video: SELECT_VIDEO_COLUMNS })
		.from(selects)
		.innerJoin(videos, eq(videos.id, selects.videoId))
		.where(conditions.length > 0 ? and(...conditions) : undefined)
		.orderBy(...order)
		.limit(query.limit + 1)
		.offset(offset);
	const page = offsetPage(rows, query.limit, offset);
	const known = new Map(page.data.map((r) => [r.video.id, r.video]));
	const shaped = await hydrateSelects(
		db,
		page.data.map((r) => r.row),
		known,
	);
	const data = await expandSelects(db, principal, shaped, expand);
	return c.json<ListResponse<SelectExpanded>>({ data, nextCursor: page.nextCursor });
});

// ---------------------------------------------------------------------------
// POST /selects

selectsRoutes.post("/selects", async (c) => {
	const { db, user } = c.var;
	requireWrite(user);
	const body = await parseBody(c, createSelectBody);
	const video = (await loadSelectVideos(db, [body.videoId])).get(body.videoId);
	if (!video) apiError(404, "not_found", "Video not found.");
	const row = newSelectRow(body, video, user.id, principalKeyId(c), Date.now());
	await db.insert(selects).values(row);
	const [select] = await hydrateSelects(db, [row], new Map([[video.id, video]]));
	if (!select) throw new Error("hydrateSelects dropped a new select");
	await selectEmitter(c)(video, "select.created", { select });
	setEtag(c, select.etag);
	return c.json<{ select: Select }>({ select }, 201);
});

// ---------------------------------------------------------------------------
// POST /selects/bulk

selectsRoutes.post("/selects/bulk", async (c) => {
	const { db, user } = c.var;
	requireWrite(user);
	const dryRun = isDryRun(c);
	const body = await parseBody(c, bulkSelectsBody);
	const videoRows = await loadSelectVideos(
		db,
		body.create.map((item) => item.videoId),
	);
	const now = Date.now();
	const keyId = principalKeyId(c);
	const rows = body.create.map((item, i) => {
		const where = `create.${i}: `;
		const video = videoRows.get(item.videoId);
		if (!video) {
			apiError(404, "not_found", `${where}Video ${item.videoId} not found.`, {
				details: { id: item.videoId, index: i },
			});
		}
		return newSelectRow(item, video, user.id, keyId, now, where);
	});
	const created = await hydrateSelects(db, rows, videoRows);
	if (dryRun) return c.json<BulkSelectsResult>({ dryRun, created });

	const statements: BatchItem<"sqlite">[] = [];
	for (let i = 0; i < rows.length; i += SELECT_ROWS_PER_STATEMENT) {
		statements.push(db.insert(selects).values(rows.slice(i, i + SELECT_ROWS_PER_STATEMENT)));
	}
	await runBatch(db, statements);
	const emit = selectEmitter(c);
	await Promise.all(
		created.map((select) => {
			const video = videoRows.get(select.videoId);
			return video ? emit(video, "select.created", { select }) : undefined;
		}),
	);
	return c.json<BulkSelectsResult>({ dryRun, created });
});

// ---------------------------------------------------------------------------
// GET/PATCH/DELETE /selects/:selectId

selectsRoutes.get("/selects/:selectId", async (c) => {
	const { db, principal } = c.var;
	const query = parseQuery(c, operationQuery("selects.get")) as { expand?: string };
	const expand = parseExpand(query.expand, SELECT_EXPANDS);
	const { row, video } = await getSelectOr404(db, c.req.param("selectId"));
	const [shaped] = await hydrateSelects(db, [row], new Map([[video.id, video]]));
	if (!shaped) apiError(404, "not_found", "Select not found.");
	const [select] = await expandSelects(db, principal, [shaped], expand);
	if (!select) throw new Error("expandSelects dropped the select");
	setEtag(c, select.etag);
	return c.json<{ select: SelectExpanded }>({ select });
});

selectsRoutes.patch("/selects/:selectId", async (c) => {
	const { db, user } = c.var;
	requireWrite(user);
	const dryRun = isDryRun(c);
	const { row: current, video } = await getSelectOr404(db, c.req.param("selectId"));
	checkIfMatch(c, etagOf(current.updatedAt));
	const body = await parseBody(c, updateSelectBody);

	const start = body.start === undefined ? current.startSeconds : resolveTime(body.start, video, "start", "");
	const end = body.end === undefined ? current.endSeconds : resolveTime(body.end, video, "end", "");
	if (body.start !== undefined || body.end !== undefined) checkRange(start, end, video, "");

	const fields: Partial<SelectRow> = {};
	if (start !== current.startSeconds) fields.startSeconds = start;
	if (end !== current.endSeconds) fields.endSeconds = end;
	if (body.name !== undefined && body.name !== current.name) fields.name = body.name;
	if (body.note !== undefined && body.note !== current.note) fields.note = body.note;
	if (body.tags !== undefined) {
		const tags = normalizeTags(body.tags);
		if (JSON.stringify(tags) !== JSON.stringify(current.tags)) fields.tags = tags;
	}
	if (body.color !== undefined && body.color !== current.color) fields.color = body.color;

	const known = new Map([[video.id, video]]);
	if (Object.keys(fields).length === 0) {
		const [select] = await hydrateSelects(db, [current], known);
		if (!select) apiError(404, "not_found", "Select not found.");
		setEtag(c, select.etag);
		return c.json<{ select: Select }>({ select });
	}
	const now = Math.max(Date.now(), current.updatedAt + 1);
	let row: SelectRow = { ...current, ...fields, updatedAt: now };
	if (!dryRun) {
		const [updated] = await db
			.update(selects)
			.set({ ...fields, updatedAt: now })
			.where(and(eq(selects.id, current.id), eq(selects.updatedAt, current.updatedAt)))
			.returning();
		if (!updated) {
			apiError(412, "precondition_failed", "The select changed while this request ran.", {
				details: { etag: etagOf(current.updatedAt) },
			});
		}
		row = updated;
	}
	const [select, previous] = await hydrateSelects(db, [row, current], known);
	if (!select || !previous) throw new Error("hydrateSelects dropped a select");
	if (!dryRun) await selectEmitter(c)(video, "select.updated", { select, previous });
	setEtag(c, select.etag);
	return c.json<{ select: Select }>({ select });
});

selectsRoutes.delete("/selects/:selectId", async (c) => {
	const { db, user, principal } = c.var;
	requireWrite(user);
	const dryRun = isDryRun(c);
	const { row, video } = await getSelectOr404(db, c.req.param("selectId"));
	checkIfMatch(c, etagOf(row.updatedAt));
	const uses = await db
		.select({ stringoutId: stringoutItems.stringoutId, projectId: stringouts.projectId })
		.from(stringoutItems)
		.innerJoin(stringouts, eq(stringouts.id, stringoutItems.stringoutId))
		.where(eq(stringoutItems.selectId, row.id));
	const allStringouts = [...new Set(uses.map((u) => u.stringoutId))];
	const folders = await visibleProjectIds(db, principal);
	const visibleStringouts = [
		...new Set(
			uses
				.filter((u) => !folders || (u.projectId !== null && folders.has(u.projectId)))
				.map((u) => u.stringoutId),
		),
	];
	const result: SelectDeleteResult = {
		id: row.id,
		dryRun,
		deleted: !dryRun,
		stringoutIds: visibleStringouts,
		removesItems: uses.length,
	};
	if (dryRun) return c.json<SelectDeleteResult>(result);

	const [previous] = await hydrateSelects(db, [row], new Map([[video.id, video]]));
	const now = Date.now();
	const statements: BatchItem<"sqlite">[] = [
		db.delete(stringoutItems).where(eq(stringoutItems.selectId, row.id)),
		db.delete(selects).where(eq(selects.id, row.id)),
	];
	for (const part of chunk(allStringouts)) {
		statements.push(db.update(stringouts).set({ updatedAt: now }).where(inArray(stringouts.id, part)));
	}
	await runBatch(db, statements);
	await selectEmitter(c)(video, "select.deleted", {
		previous: previous ?? null,
		stringoutIds: allStringouts,
	});
	if (allStringouts.length > 0) {
		const changed: StringoutRow[] = [];
		for (const part of chunk(allStringouts)) {
			changed.push(...(await db.select().from(stringouts).where(inArray(stringouts.id, part))));
		}
		for (const stringout of await shapeStringouts(db, principal, changed, false)) {
			emitStringout(c, "stringout.updated", stringout);
		}
	}
	return c.json<SelectDeleteResult>(result);
});
