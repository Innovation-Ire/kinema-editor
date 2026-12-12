// Stringouts: ordered lists of selects, exported as OTIO, EDL or CSV
// (apps/worker/api/selects-export.ts). Registry entries:
// shared/operations/selects.ts; schemas: shared/schemas/selects.ts; tables:
// apps/worker/db/schema/selects.ts; what they share with selects and collections:
// selects-common.ts.
//
// Visibility: a stringout is filed in a folder or at team level (projectId
// null), like folders: a folder-limited key sees only those filed inside its
// folders. Inside one, items on videos the caller can't see are left out and
// counted, never shown.
import { and, asc, eq, inArray, type SQL, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { Context } from "hono";
import { Hono } from "hono";
import type { z } from "zod";
import type { ListResponse } from "#shared/contract.ts";
import {
	addStringoutItemsBody,
	type ContainerDeleteResult,
	createStringoutBody,
	DEFAULT_TIMELINE_RATE,
	type listStringoutsQuery,
	MAX_STRINGOUT_ITEMS,
	type Select,
	type Stringout,
	type StringoutItem,
	setStringoutItemsBody,
	type timelineQuery,
	updateStringoutBody,
} from "#shared/schemas/selects.ts";
import { currentTeam } from "../bootstrap.ts";
import type { Db } from "../db/client.ts";
import { apiKeys } from "../db/schema/auth.ts";
import { selects, stringoutItems, stringouts } from "../db/schema/selects.ts";
import { users, videoFiles, videos } from "../db/schema.ts";
import type { EmitEventInput } from "../events/emit.ts";
import { type AppEnv, apiError, newId, type Principal } from "../http.ts";
import { toCsv } from "../timeline/csv.ts";
import { toEdl } from "../timeline/edl.ts";
import { toOtio } from "../timeline/otio.ts";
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
import { toUserSummary } from "./mappers.ts";
import {
	checkFolder,
	containerListConditions,
	containerOrder,
	containerPatch,
	creators,
	emitWithTeam,
	hydrateSelects,
	loadSelectVideos,
	principalKeyId,
	SELECT_VIDEO_COLUMNS,
	type SelectRow,
	type SelectVideo,
	type StringoutRow,
	videoVisibility,
} from "./selects-common.ts";
import {
	CSV_COLUMNS,
	dominantRate,
	type ExportClip,
	type ExportTimeline,
	recordStart,
	stringoutCsvRows,
	stringoutTimeline,
} from "./selects-export.ts";

export const stringoutsRoutes = new Hono<AppEnv>();

type StringoutItemRow = typeof stringoutItems.$inferSelect;

/** Guarded item inserts bind 5 parameters a row (the guard subquery takes 2). */
const ITEM_ROWS_PER_STATEMENT = 19;

// ---------------------------------------------------------------------------
// Stringouts: shaping

type ItemView = { item: StringoutItemRow; select: SelectRow | undefined; video: SelectVideo | undefined };

type LoadedItems = {
	items: Map<string, ItemView[]>;
	/** Each item's select's "createdBy", from the same query. */
	selectCreators: Map<string, Select["createdBy"]>;
};

/**
 * The stringouts' items with their selects, the selects' videos and creators,
 * in one query per chunk (chunks in parallel): one D1 round trip.
 */
async function loadItems(db: Db, stringoutIds: readonly string[]): Promise<LoadedItems> {
	const out = new Map<string, ItemView[]>(stringoutIds.map((id) => [id, []]));
	const selectCreators = new Map<string, Select["createdBy"]>();
	if (stringoutIds.length === 0) return { items: out, selectCreators };
	const parts = await Promise.all(
		chunk([...new Set(stringoutIds)]).map((part) =>
			db
				.select({
					item: stringoutItems,
					select: selects,
					video: SELECT_VIDEO_COLUMNS,
					creator: users,
					keyName: apiKeys.name,
				})
				.from(stringoutItems)
				.leftJoin(selects, eq(selects.id, stringoutItems.selectId))
				.leftJoin(videos, eq(videos.id, selects.videoId))
				.leftJoin(users, eq(users.id, selects.createdById))
				.leftJoin(apiKeys, eq(apiKeys.id, selects.createdByKeyId))
				.where(inArray(stringoutItems.stringoutId, part))
				.orderBy(asc(stringoutItems.stringoutId), asc(stringoutItems.position)),
		),
	);
	for (const row of parts.flat()) {
		const select = row.select ?? undefined;
		const video = select && row.video?.id ? row.video : undefined;
		out.get(row.item.stringoutId)?.push({ item: row.item, select, video });
		if (select && !selectCreators.has(select.id)) {
			selectCreators.set(select.id, {
				...toUserSummary(row.creator ?? undefined),
				via: select.createdByKeyId ? { keyId: select.createdByKeyId, keyName: row.keyName ?? null } : null,
			});
		}
	}
	return { items: out, selectCreators };
}

/** Stringout rows -> the API shape for this principal, items inlined when asked. Keeps order. */
export async function shapeStringouts(
	db: Db,
	principal: Principal,
	rows: readonly StringoutRow[],
	withItems: boolean,
): Promise<Stringout[]> {
	if (rows.length === 0) return [];
	// Items (with selects, videos and their creators), visibility and the
	// stringouts' creators side by side; shaping the selects then needs no D1.
	const [{ items, selectCreators }, canSee, by] = await Promise.all([
		loadItems(
			db,
			rows.map((r) => r.id),
		),
		videoVisibility(db, principal),
		creators(db, rows),
	]);
	const allViews = [...items.values()].flat();
	const visibleViews = allViews.filter((v) => v.select && v.video && canSee(v.video));
	const shapedSelects = new Map(
		(
			await hydrateSelects(
				db,
				[
					...new Map(
						visibleViews.flatMap((v) => (v.select ? [[v.select.id, v.select] as const] : [])),
					).values(),
				],
				new Map(visibleViews.flatMap((v) => (v.video ? [[v.video.id, v.video] as const] : []))),
				selectCreators,
			)
		).map((s) => [s.id, s]),
	);
	return rows.map((row) => {
		const views = items.get(row.id) ?? [];
		const visible: StringoutItem[] = [];
		let hidden = 0;
		let missing = 0;
		for (const [index, view] of views.entries()) {
			if (!view.select || !view.video) {
				missing++;
				continue;
			}
			if (!canSee(view.video)) {
				hidden++;
				continue;
			}
			const select = shapedSelects.get(view.select.id);
			if (!select) {
				missing++;
				continue;
			}
			visible.push({ position: index, selectId: view.item.selectId, note: view.item.note, select });
		}
		const duration = visible.reduce((sum, item) => sum + item.select.durationSeconds, 0);
		return {
			id: row.id,
			name: row.name,
			description: row.description,
			folderId: row.projectId,
			...(withItems ? { items: visible } : {}),
			itemCount: views.length,
			hiddenItemCount: hidden,
			missingItemCount: missing,
			durationSeconds: Math.round(duration * 1e6) / 1e6,
			createdBy: by(row),
			createdAt: row.createdAt,
			updatedAt: row.updatedAt,
			etag: etagOf(row.updatedAt),
		};
	});
}

async function shapeStringout(db: Db, principal: Principal, row: StringoutRow): Promise<Stringout> {
	const [stringout] = await shapeStringouts(db, principal, [row], true);
	if (!stringout) throw new Error("shapeStringouts dropped a stringout");
	return stringout;
}

/**
 * Events carry the stringout without items or per-viewer counts: subscribers
 * may see less than the actor did, so they GET it to see the items.
 */
export function emitStringout(
	c: Context<AppEnv>,
	type: EmitEventInput["type"],
	stringout: Stringout,
	extra = {},
): void {
	const {
		items: _items,
		hiddenItemCount: _h,
		missingItemCount: _m,
		durationSeconds: _d,
		...safe
	} = stringout;
	void emitWithTeam(c, type, stringout.folderId, { stringout: safe, ...extra });
}

async function getStringoutOr404(db: Db, id: string): Promise<StringoutRow> {
	const row = await db.select().from(stringouts).where(eq(stringouts.id, id)).get();
	if (!row) apiError(404, "not_found", "Stringout not found.");
	return row;
}

type ItemInput = { selectId: string; note?: string | null };

/**
 * Every select an item names must exist and be visible. Like enforce.ts's
 * body rules: an unconstrained caller gets 404 for a missing select; a
 * constrained key gets 403 outside_key_constraints for missing or hidden ones.
 */
async function checkItemSelects(db: Db, principal: Principal, items: readonly ItemInput[]): Promise<void> {
	const ids = [...new Set(items.map((i) => i.selectId))];
	if (ids.length === 0) return;
	const found = new Map<string, SelectVideo>();
	for (const part of chunk(ids)) {
		const rows = await db
			.select({ id: selects.id, video: SELECT_VIDEO_COLUMNS })
			.from(selects)
			.innerJoin(videos, eq(videos.id, selects.videoId))
			.where(inArray(selects.id, part));
		for (const r of rows) found.set(r.id, r.video);
	}
	const canSee = await videoVisibility(db, principal);
	const constrained = principal.constraints?.folderIds || principal.constraints?.videoKinds;
	for (const id of ids) {
		const video = found.get(id);
		if (constrained && (!video || !canSee(video))) {
			apiError(
				403,
				"outside_key_constraints",
				"This API key can't use selects outside its folders or video kinds.",
			);
		}
		if (!video) apiError(404, "not_found", `Select ${id} not found.`, { details: { id } });
	}
}

/**
 * Statements that replace a stringout's items, guarded against a concurrent
 * write: the first statement moves updated_at from `expectedUpdatedAt` to
 * `now`, and the rest only apply if it did. Each inserted row takes its
 * stringout_id from a subquery that is NULL when the guard fails, so the NOT
 * NULL constraint rolls the whole batch back (writeItems answers 409).
 */
function replaceItemsStatements(
	db: Db,
	stringoutId: string,
	expectedUpdatedAt: number,
	now: number,
	items: readonly ItemInput[],
): BatchItem<"sqlite">[] {
	const guard = sql`(select updated_at from stringouts where id = ${stringoutId}) = ${now}`;
	const guardedId = sql`(select s.id from stringouts s where s.id = ${stringoutId} and s.updated_at = ${now})`;
	const statements: BatchItem<"sqlite">[] = [
		db
			.update(stringouts)
			.set({ updatedAt: now })
			.where(and(eq(stringouts.id, stringoutId), eq(stringouts.updatedAt, expectedUpdatedAt))),
		db.delete(stringoutItems).where(and(eq(stringoutItems.stringoutId, stringoutId), guard)),
	];
	statements.push(...insertItemStatements(db, guardedId, items));
	return statements;
}

/** Inserts for a stringout's items, positions from 0. `stringoutId` may be a guard subquery. */
function insertItemStatements(
	db: Db,
	stringoutId: string | SQL,
	items: readonly ItemInput[],
): BatchItem<"sqlite">[] {
	const statements: BatchItem<"sqlite">[] = [];
	for (let i = 0; i < items.length; i += ITEM_ROWS_PER_STATEMENT) {
		statements.push(
			db.insert(stringoutItems).values(
				items.slice(i, i + ITEM_ROWS_PER_STATEMENT).map((item, j) => ({
					stringoutId,
					position: i + j,
					selectId: item.selectId,
					note: item.note ?? null,
				})),
			),
		);
	}
	return statements;
}

async function writeItems(
	c: Context<AppEnv>,
	current: StringoutRow,
	items: readonly ItemInput[],
): Promise<StringoutRow> {
	const db = c.var.db;
	const now = Math.max(Date.now(), current.updatedAt + 1);
	const conflict = (etag: string) =>
		apiError(409, "conflict", "The stringout changed while this request ran; nothing was written.", {
			hint: "GET the stringout again and retry.",
			details: { etag },
		});
	try {
		await runBatch(db, replaceItemsStatements(db, current.id, current.updatedAt, now, items));
	} catch (error) {
		const after = await getStringoutOr404(db, current.id);
		if (after.updatedAt !== now) conflict(etagOf(after.updatedAt));
		throw error;
	}
	const after = await getStringoutOr404(db, current.id);
	if (after.updatedAt !== now) conflict(etagOf(after.updatedAt));
	return after;
}

async function currentItems(db: Db, stringoutId: string): Promise<StringoutItemRow[]> {
	return db
		.select()
		.from(stringoutItems)
		.where(eq(stringoutItems.stringoutId, stringoutId))
		.orderBy(asc(stringoutItems.position));
}

// ---------------------------------------------------------------------------
// Stringouts: routes

stringoutsRoutes.get("/stringouts", async (c) => {
	const { db, principal } = c.var;
	const query = parseQuery(c, operationQuery("stringouts.list")) as z.output<typeof listStringoutsQuery>;
	const expand = parseExpand(query.expand, ["items"] as const);
	const offset = cursorOffset(query.cursor);
	const team = await currentTeam(db);
	const conditions = containerListConditions(stringouts, team.id, principal, query);
	const order = containerOrder(stringouts, query.sort);
	const rows = await db
		.select()
		.from(stringouts)
		.where(and(...conditions))
		.orderBy(...order)
		.limit(query.limit + 1)
		.offset(offset);
	const page = offsetPage(rows, query.limit, offset);
	const data = await shapeStringouts(db, principal, page.data, expand.has("items"));
	return c.json<ListResponse<Stringout>>({ data, nextCursor: page.nextCursor });
});

stringoutsRoutes.post("/stringouts", async (c) => {
	const { db, user, principal } = c.var;
	requireWrite(user);
	const body = await parseBody(c, createStringoutBody);
	const team = await currentTeam(db);
	await checkFolder(db, body.folderId, team.id);
	const items = body.items ?? [];
	await checkItemSelects(db, principal, items);
	const now = Date.now();
	const row: StringoutRow = {
		id: newId(),
		teamId: team.id,
		projectId: body.folderId ?? null,
		name: body.name,
		description: body.description ?? null,
		createdById: user.id,
		createdByKeyId: principalKeyId(c),
		createdAt: now,
		updatedAt: now,
	};
	await runBatch(db, [db.insert(stringouts).values(row), ...insertItemStatements(db, row.id, items)]);
	const stringout = await shapeStringout(db, principal, row);
	emitStringout(c, "stringout.created", stringout);
	setEtag(c, stringout.etag);
	return c.json<{ stringout: Stringout }>({ stringout }, 201);
});

stringoutsRoutes.get("/stringouts/:stringoutId", async (c) => {
	const { db, principal } = c.var;
	const row = await getStringoutOr404(db, c.req.param("stringoutId"));
	const stringout = await shapeStringout(db, principal, row);
	setEtag(c, stringout.etag);
	return c.json<{ stringout: Stringout }>({ stringout });
});

stringoutsRoutes.patch("/stringouts/:stringoutId", async (c) => {
	const { db, user, principal } = c.var;
	requireWrite(user);
	const current = await getStringoutOr404(db, c.req.param("stringoutId"));
	checkIfMatch(c, etagOf(current.updatedAt));
	const body = await parseBody(c, updateStringoutBody);
	const { fields, previous } = await containerPatch(db, current, body);
	let row = current;
	if (Object.keys(fields).length > 0) {
		const now = Math.max(Date.now(), current.updatedAt + 1);
		const [updated] = await db
			.update(stringouts)
			.set({ ...fields, updatedAt: now })
			.where(and(eq(stringouts.id, current.id), eq(stringouts.updatedAt, current.updatedAt)))
			.returning();
		if (!updated) {
			apiError(412, "precondition_failed", "The stringout changed while this request ran.", {
				details: { etag: etagOf(current.updatedAt) },
			});
		}
		row = updated;
	}
	const stringout = await shapeStringout(db, principal, row);
	if (row !== current) emitStringout(c, "stringout.updated", stringout, { previous });
	setEtag(c, stringout.etag);
	return c.json<{ stringout: Stringout }>({ stringout });
});

stringoutsRoutes.delete("/stringouts/:stringoutId", async (c) => {
	const { db, user, principal } = c.var;
	requireWrite(user);
	const dryRun = isDryRun(c);
	const row = await getStringoutOr404(db, c.req.param("stringoutId"));
	const items = await currentItems(db, row.id);
	const result: ContainerDeleteResult = { id: row.id, dryRun, deleted: !dryRun, removesItems: items.length };
	if (dryRun) return c.json<ContainerDeleteResult>(result);
	const previous = await shapeStringout(db, principal, row);
	await runBatch(db, [
		db.delete(stringoutItems).where(eq(stringoutItems.stringoutId, row.id)),
		db.delete(stringouts).where(eq(stringouts.id, row.id)),
	]);
	const { items: _items, hiddenItemCount: _h, missingItemCount: _m, durationSeconds: _d, ...safe } = previous;
	await emitWithTeam(c, "stringout.deleted", row.projectId, { previous: safe });
	return c.json<ContainerDeleteResult>(result);
});

stringoutsRoutes.put("/stringouts/:stringoutId/items", async (c) => {
	const { db, user, principal } = c.var;
	requireWrite(user);
	const current = await getStringoutOr404(db, c.req.param("stringoutId"));
	checkIfMatch(c, etagOf(current.updatedAt));
	const body = await parseBody(c, setStringoutItemsBody);
	const before = await shapeStringout(db, principal, current);
	if (before.hiddenItemCount > 0) {
		apiError(
			403,
			"outside_key_constraints",
			`This stringout has ${before.hiddenItemCount} items on videos outside this API key's folders or kinds, so the key can't replace its items.`,
			{
				hint: "Append with POST /stringouts/:stringoutId/items, or use a key without a folder or kind limit.",
			},
		);
	}
	await checkItemSelects(db, principal, body.items);
	const row = await writeItems(c, current, body.items);
	const stringout = await shapeStringout(db, principal, row);
	emitStringout(c, "stringout.updated", stringout);
	setEtag(c, stringout.etag);
	return c.json<{ stringout: Stringout }>({ stringout });
});

stringoutsRoutes.post("/stringouts/:stringoutId/items", async (c) => {
	const { db, user, principal } = c.var;
	requireWrite(user);
	const current = await getStringoutOr404(db, c.req.param("stringoutId"));
	const body = await parseBody(c, addStringoutItemsBody);
	await checkItemSelects(db, principal, body.items);
	const existing: ItemInput[] = (await currentItems(db, current.id)).map((i) => ({
		selectId: i.selectId,
		note: i.note,
	}));
	if (existing.length + body.items.length > MAX_STRINGOUT_ITEMS) {
		apiError(
			400,
			"invalid_body",
			`A stringout holds at most ${MAX_STRINGOUT_ITEMS} items (it has ${existing.length}, adding ${body.items.length}).`,
		);
	}
	const at = Math.min(body.at ?? existing.length, existing.length);
	const next = [...existing.slice(0, at), ...body.items, ...existing.slice(at)];
	const row = await writeItems(c, current, next);
	const stringout = await shapeStringout(db, principal, row);
	emitStringout(c, "stringout.updated", stringout);
	setEtag(c, stringout.etag);
	return c.json<{ stringout: Stringout }>({ stringout });
});

stringoutsRoutes.get("/stringouts/:stringoutId/timeline", async (c) => {
	const { db, principal } = c.var;
	const query = parseQuery(c, operationQuery("stringouts.timeline")) as z.output<typeof timelineQuery>;
	const row = await getStringoutOr404(db, c.req.param("stringoutId"));
	const stringout = await shapeStringout(db, principal, row);
	const items = stringout.items ?? [];

	// The original file's name for each video (else the review copy's).
	const files = new Map<string, { source: string | null; proxy: string | null }>();
	const videoIds = [...new Set(items.map((i) => i.select.videoId))];
	for (const part of chunk(videoIds)) {
		const rows = await db
			.select({ videoId: videoFiles.videoId, role: videoFiles.role, filename: videoFiles.filename })
			.from(videoFiles)
			.where(inArray(videoFiles.videoId, part));
		for (const f of rows) {
			const entry = files.get(f.videoId) ?? { source: null, proxy: null };
			entry[f.role] = f.filename;
			files.set(f.videoId, entry);
		}
	}
	const videoRows = await loadSelectVideos(db, videoIds);
	const clips: ExportClip[] = items.flatMap((item) => {
		const video = videoRows.get(item.select.videoId);
		if (!video) return [];
		const file = files.get(video.id);
		return [
			{
				selectId: item.selectId,
				videoId: video.id,
				videoTitle: video.title,
				filename: file?.source ?? file?.proxy ?? null,
				frameRate: video.frameRate,
				videoDurationSeconds: video.durationSeconds,
				start: item.select.start,
				end: item.select.end,
				name: item.select.name,
				note: item.select.note,
				itemNote: item.note,
				tags: item.select.tags,
				color: item.select.color,
			},
		];
	});
	const rate =
		query.rate ??
		dominantRate(
			clips.map((clip) => clip.frameRate),
			DEFAULT_TIMELINE_RATE,
		);
	const startText = query.startTimecode ?? "01:00:00:00";
	const start = recordStart(startText, rate);
	if (start === null) {
		apiError(
			400,
			"invalid_query",
			`startTimecode: "${startText}" isn't a timecode at ${rate} frames per second.`,
		);
	}
	const timeline: ExportTimeline = {
		stringoutId: stringout.id,
		name: stringout.name,
		rate,
		...start,
		clips,
		hiddenItemCount: stringout.hiddenItemCount,
		missingItemCount: stringout.missingItemCount,
	};
	c.header("Kinema-Hidden-Items", String(stringout.hiddenItemCount));
	const stem = stringout.name.replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 80) || "stringout";
	if (query.format === "edl") {
		return c.body(toEdl(stringoutTimeline(timeline), { locators: false }), 200, {
			"Content-Type": "text/plain; charset=utf-8",
			"Content-Disposition": `attachment; filename="${stem}.edl"`,
		});
	}
	if (query.format === "csv") {
		return c.body(toCsv(CSV_COLUMNS, stringoutCsvRows(timeline)), 200, {
			"Content-Type": "text/csv; charset=utf-8",
			"Content-Disposition": `attachment; filename="${stem}.csv"`,
		});
	}
	c.header("Content-Disposition", `inline; filename="${stem}.otio"`);
	return c.json(toOtio(stringoutTimeline(timeline)));
});
