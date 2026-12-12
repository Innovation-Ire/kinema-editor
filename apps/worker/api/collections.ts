// Collections: manual lists of videos, or smart ones (a stored GET /videos
// query evaluated live through the caller's own visibility). Registry
// entries: shared/operations/selects.ts; schemas: shared/schemas/selects.ts;
// tables: apps/worker/db/schema/selects.ts; what they share with selects and
// stringouts: selects-common.ts.
//
// Visibility: a collection is filed in a folder or at team level (projectId
// null), like folders: a folder-limited key sees only those filed inside its
// folders. Inside one, members on videos the caller can't see are left out
// and counted, never shown.
import { and, asc, eq, inArray } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { Context } from "hono";
import { Hono } from "hono";
import type { z } from "zod";
import type { ListResponse, VideoKind } from "#shared/contract.ts";
import { operationById } from "#shared/operations.ts";
import {
	type Collection,
	type ContainerDeleteResult,
	collectionVideosBody,
	createCollectionBody,
	type listCollectionsQuery,
	MAX_COLLECTION_VIDEOS,
	SMART_FILTER_EXCLUDED_KEYS,
	type SmartFilter,
	updateCollectionBody,
} from "#shared/schemas/selects.ts";
import { currentTeam } from "../bootstrap.ts";
import type { Db } from "../db/client.ts";
import { collections, collectionVideos } from "../db/schema/selects.ts";
import { videos } from "../db/schema.ts";
import type { EmitEventInput } from "../events/emit.ts";
import { type AppEnv, apiError, newId, type Principal } from "../http.ts";
import { chunk, parseBody, requireWrite, runBatch } from "./access.ts";
import { callApiAs, callContextOf, callerHeaders } from "./call-api-as.ts";
import {
	checkIfMatch,
	cursorOffset,
	etagOf,
	isDryRun,
	offsetPage,
	operationQuery,
	parseQuery,
	setEtag,
} from "./conventions.ts";
import { videoVisibilityConditions } from "./key-scope.ts";
import { hydrateVideos } from "./mappers.ts";
import {
	checkFolder,
	containerListConditions,
	containerOrder,
	containerPatch,
	creators,
	emitWithTeam,
	loadSelectVideos,
	principalKeyId,
	videoVisibility,
} from "./selects-common.ts";

export const collectionsRoutes = new Hono<AppEnv>();

type CollectionRow = typeof collections.$inferSelect;

const MEMBER_ROWS_PER_STATEMENT = 24;

// ---------------------------------------------------------------------------
// Collections: shaping and smart filters

async function shapeCollections(
	db: Db,
	principal: Principal,
	rows: readonly CollectionRow[],
): Promise<Collection[]> {
	if (rows.length === 0) return [];
	const manualIds = rows.filter((r) => r.kind === "manual").map((r) => r.id);
	const members = new Map<
		string,
		{ videoId: string; video: { projectId: string; kind: VideoKind } | null }[]
	>();
	for (const part of chunk(manualIds)) {
		const found = await db
			.select({
				collectionId: collectionVideos.collectionId,
				videoId: collectionVideos.videoId,
				projectId: videos.projectId,
				kind: videos.kind,
			})
			.from(collectionVideos)
			.leftJoin(videos, eq(videos.id, collectionVideos.videoId))
			.where(inArray(collectionVideos.collectionId, part))
			.orderBy(asc(collectionVideos.position), asc(collectionVideos.addedAt), asc(collectionVideos.videoId));
		for (const m of found) {
			const list = members.get(m.collectionId) ?? [];
			list.push({
				videoId: m.videoId,
				video: m.projectId !== null && m.kind !== null ? { projectId: m.projectId, kind: m.kind } : null,
			});
			members.set(m.collectionId, list);
		}
	}
	const canSee = await videoVisibility(db, principal);
	const by = await creators(db, rows);
	return rows.map((row) => {
		const list = members.get(row.id) ?? [];
		const visible = list.filter((m) => m.video && canSee(m.video)).map((m) => m.videoId);
		const manual = row.kind === "manual";
		return {
			id: row.id,
			kind: row.kind,
			name: row.name,
			description: row.description,
			folderId: row.projectId,
			filter: manual ? null : (row.filter ?? {}),
			videoIds: manual ? visible : null,
			videoCount: manual ? visible.length : null,
			hiddenVideoCount: manual ? list.length - visible.length : 0,
			createdBy: by(row),
			createdAt: row.createdAt,
			updatedAt: row.updatedAt,
			etag: etagOf(row.updatedAt),
		};
	});
}

async function shapeCollection(db: Db, principal: Principal, row: CollectionRow): Promise<Collection> {
	const [collection] = await shapeCollections(db, principal, [row]);
	if (!collection) throw new Error("shapeCollections dropped a collection");
	return collection;
}

/** Events leave out members and per-viewer counts (subscribers may see less than the actor). */
async function emitCollection(
	c: Context<AppEnv>,
	type: EmitEventInput["type"],
	collection: Collection,
	key: "collection" | "previous" = "collection",
	extra: Record<string, unknown> = {},
): Promise<void> {
	const { videoIds: _v, videoCount: _c, hiddenVideoCount: _h, ...safe } = collection;
	await emitWithTeam(c, type, collection.folderId, { [key]: safe, ...extra });
}

async function getCollectionOr404(db: Db, id: string): Promise<CollectionRow> {
	const row = await db.select().from(collections).where(eq(collections.id, id)).get();
	if (!row) apiError(404, "not_found", "Collection not found.");
	return row;
}

/**
 * Runs GET /videos as the caller, through the whole app: the same query code,
 * validation, visibility and paging as calling it directly. That is how smart
 * collections are evaluated (and their filters validated), so no filtering
 * logic is duplicated here.
 */
async function callVideosList(c: Context<AppEnv>, params: Record<string, string>): Promise<Response> {
	const url = new URL("/api/videos", new URL(c.req.url).origin);
	for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
	const headers = callerHeaders(c);
	headers.set("accept", "application/json");
	headers.set("kinema-request-id", `${c.var.requestId}.videos`.slice(0, 100));
	return callApiAs(callContextOf(c), new Request(url, { method: "GET", headers }));
}

/** A smart filter as query-string text. */
function filterParams(filter: SmartFilter): Record<string, string> {
	return Object.fromEntries(Object.entries(filter).map(([k, v]) => [k, String(v)]));
}

/**
 * Validates a smart filter against GET /videos: only its query parameters
 * (not limit, cursor or expand), its zod schema, then a one-row run of the
 * real handler so its own checks (enum lists, id counts) apply too.
 */
async function validateFilter(c: Context<AppEnv>, filter: SmartFilter): Promise<void> {
	const schema = operationById("videos.list")?.query;
	if (!schema) throw new Error("videos.list has no query schema");
	const allowed = Object.keys(schema.shape).filter(
		(k) => !(SMART_FILTER_EXCLUDED_KEYS as readonly string[]).includes(k),
	);
	for (const key of Object.keys(filter)) {
		if ((SMART_FILTER_EXCLUDED_KEYS as readonly string[]).includes(key)) {
			apiError(
				400,
				"invalid_body",
				`filter: ${key} can't be stored; paging and expansion belong to each read.`,
				{
					hint: `Use only these GET /videos parameters: ${allowed.join(", ")}.`,
				},
			);
		}
		if (!allowed.includes(key)) {
			apiError(400, "invalid_body", `filter: GET /videos has no parameter "${key}".`, {
				hint: `Use only these GET /videos parameters: ${allowed.join(", ")}.`,
			});
		}
	}
	const text = filterParams(filter);
	const parsed = schema.safeParse(text);
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		const where = issue && issue.path.length > 0 ? `.${issue.path.map(String).join(".")}` : "";
		apiError(400, "invalid_body", `filter${where}: ${issue?.message ?? "invalid"}`);
	}
	const res = await callVideosList(c, { ...text, limit: "1" });
	if (res.status === 400) {
		const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
		apiError(400, "invalid_body", `filter: ${body?.error?.message ?? "GET /videos rejects it."}`);
	}
	await res.body?.cancel();
}

/** Members in order; collection ids for each video already in it. */
async function memberRows(db: Db, collectionId: string) {
	return db
		.select()
		.from(collectionVideos)
		.where(eq(collectionVideos.collectionId, collectionId))
		.orderBy(asc(collectionVideos.position));
}

/** Insert statements for new members, appended after `startPosition`. Existing ones are ignored. */
function addMemberStatements(
	db: Db,
	collectionId: string,
	videoIds: readonly string[],
	startPosition: number,
	now: number,
): BatchItem<"sqlite">[] {
	const statements: BatchItem<"sqlite">[] = [];
	for (let i = 0; i < videoIds.length; i += MEMBER_ROWS_PER_STATEMENT) {
		statements.push(
			db
				.insert(collectionVideos)
				.values(
					videoIds.slice(i, i + MEMBER_ROWS_PER_STATEMENT).map((videoId, j) => ({
						collectionId,
						videoId,
						position: startPosition + i + j,
						addedAt: now,
					})),
				)
				.onConflictDoNothing(),
		);
	}
	return statements;
}

/** Videos named in a body must exist (404); constraints were checked by enforce.ts. */
async function checkVideosExist(db: Db, ids: readonly string[], field: string): Promise<void> {
	const found = await loadSelectVideos(db, ids);
	const missing = [...new Set(ids)].filter((id) => !found.has(id));
	if (missing.length > 0) {
		apiError(404, "not_found", `${field}: Video ${missing[0]} not found.`, {
			hint: "Nothing was changed. Drop the missing ids and retry.",
			details: { missingIds: missing },
		});
	}
}

// ---------------------------------------------------------------------------
// Collections: routes

collectionsRoutes.get("/collections", async (c) => {
	const { db, principal } = c.var;
	const query = parseQuery(c, operationQuery("collections.list")) as z.output<typeof listCollectionsQuery>;
	const offset = cursorOffset(query.cursor);
	const team = await currentTeam(db);
	const conditions = containerListConditions(collections, team.id, principal, query);
	if (query.kind) conditions.push(eq(collections.kind, query.kind));
	const order = containerOrder(collections, query.sort);
	const rows = await db
		.select()
		.from(collections)
		.where(and(...conditions))
		.orderBy(...order)
		.limit(query.limit + 1)
		.offset(offset);
	const page = offsetPage(rows, query.limit, offset);
	const data = await shapeCollections(db, principal, page.data);
	return c.json<ListResponse<Collection>>({ data, nextCursor: page.nextCursor });
});

collectionsRoutes.post("/collections", async (c) => {
	const { db, user, principal } = c.var;
	requireWrite(user);
	const body = await parseBody(c, createCollectionBody);
	const team = await currentTeam(db);
	await checkFolder(db, body.folderId, team.id);
	const videoIds = body.kind === "manual" ? [...new Set(body.videoIds ?? [])] : [];
	if (body.kind === "manual") await checkVideosExist(db, videoIds, "videoIds");
	else await validateFilter(c, body.filter);
	const now = Date.now();
	const row: CollectionRow = {
		id: newId(),
		teamId: team.id,
		projectId: body.folderId ?? null,
		kind: body.kind,
		name: body.name,
		description: body.description ?? null,
		filter: body.kind === "smart" ? body.filter : null,
		createdById: user.id,
		createdByKeyId: principalKeyId(c),
		createdAt: now,
		updatedAt: now,
	};
	await runBatch(db, [
		db.insert(collections).values(row),
		...addMemberStatements(db, row.id, videoIds, 0, now),
	]);
	const collection = await shapeCollection(db, principal, row);
	await emitCollection(c, "collection.created", collection);
	setEtag(c, collection.etag);
	return c.json<{ collection: Collection }>({ collection }, 201);
});

collectionsRoutes.get("/collections/:collectionId", async (c) => {
	const { db, principal } = c.var;
	const row = await getCollectionOr404(db, c.req.param("collectionId"));
	const collection = await shapeCollection(db, principal, row);
	setEtag(c, collection.etag);
	return c.json<{ collection: Collection }>({ collection });
});

collectionsRoutes.patch("/collections/:collectionId", async (c) => {
	const { db, user, principal } = c.var;
	requireWrite(user);
	const current = await getCollectionOr404(db, c.req.param("collectionId"));
	checkIfMatch(c, etagOf(current.updatedAt));
	const body = await parseBody(c, updateCollectionBody);
	const patch = await containerPatch(db, current, body);
	const fields: Partial<CollectionRow> = patch.fields;
	const { previous } = patch;
	if (body.filter !== undefined) {
		if (current.kind !== "smart") {
			apiError(400, "invalid_body", "filter: only smart collections have a filter.", {
				hint: "Add and remove videos with POST /collections/:collectionId/videos.",
			});
		}
		if (JSON.stringify(body.filter) !== JSON.stringify(current.filter)) {
			await validateFilter(c, body.filter);
			fields.filter = body.filter;
			previous.filter = current.filter;
		}
	}
	let row = current;
	if (Object.keys(fields).length > 0) {
		const now = Math.max(Date.now(), current.updatedAt + 1);
		const [updated] = await db
			.update(collections)
			.set({ ...fields, updatedAt: now })
			.where(and(eq(collections.id, current.id), eq(collections.updatedAt, current.updatedAt)))
			.returning();
		if (!updated) {
			apiError(412, "precondition_failed", "The collection changed while this request ran.", {
				details: { etag: etagOf(current.updatedAt) },
			});
		}
		row = updated;
	}
	const collection = await shapeCollection(db, principal, row);
	if (row !== current) await emitCollection(c, "collection.updated", collection, "collection", { previous });
	setEtag(c, collection.etag);
	return c.json<{ collection: Collection }>({ collection });
});

collectionsRoutes.delete("/collections/:collectionId", async (c) => {
	const { db, user, principal } = c.var;
	requireWrite(user);
	const dryRun = isDryRun(c);
	const row = await getCollectionOr404(db, c.req.param("collectionId"));
	const members = await memberRows(db, row.id);
	const result: ContainerDeleteResult = {
		id: row.id,
		dryRun,
		deleted: !dryRun,
		removesItems: members.length,
	};
	if (dryRun) return c.json<ContainerDeleteResult>(result);
	const previous = await shapeCollection(db, principal, row);
	await runBatch(db, [
		db.delete(collectionVideos).where(eq(collectionVideos.collectionId, row.id)),
		db.delete(collections).where(eq(collections.id, row.id)),
	]);
	await emitCollection(c, "collection.deleted", previous, "previous");
	return c.json<ContainerDeleteResult>(result);
});

collectionsRoutes.get("/collections/:collectionId/videos", async (c) => {
	const { db, principal } = c.var;
	const query = parseQuery(c, operationQuery("collections.list_videos")) as {
		limit: number;
		cursor?: string;
	};
	const row = await getCollectionOr404(db, c.req.param("collectionId"));
	if (!principal.effectiveScopes.has("videos:read")) {
		apiError(403, "insufficient_scope", "Listing a collection's videos also needs the videos:read scope.", {
			details: { missingScopes: ["videos:read"] },
		});
	}
	if (row.kind === "smart") {
		// The stored query, run now as the caller: same results and paging as GET /videos.
		const params = filterParams(row.filter ?? {});
		params.limit = String(query.limit);
		if (query.cursor) params.cursor = query.cursor;
		const res = await callVideosList(c, params);
		return new Response(res.body, { status: res.status, headers: { "content-type": "application/json" } });
	}
	const offset = cursorOffset(query.cursor);
	const found = await db
		.select({ video: videos })
		.from(collectionVideos)
		.innerJoin(videos, eq(videos.id, collectionVideos.videoId))
		.where(and(eq(collectionVideos.collectionId, row.id), ...videoVisibilityConditions(principal)))
		.orderBy(asc(collectionVideos.position), asc(collectionVideos.addedAt), asc(collectionVideos.videoId))
		.limit(query.limit + 1)
		.offset(offset);
	const page = offsetPage(
		found.map((f) => f.video),
		query.limit,
		offset,
	);
	return c.json({ data: await hydrateVideos(db, page.data), nextCursor: page.nextCursor });
});

collectionsRoutes.post("/collections/:collectionId/videos", async (c) => {
	const { db, user, principal } = c.var;
	requireWrite(user);
	const current = await getCollectionOr404(db, c.req.param("collectionId"));
	const body = await parseBody(c, collectionVideosBody);
	if (current.kind !== "manual") {
		apiError(400, "invalid_body", "Only manual collections have members you add and remove.", {
			hint: "Change a smart collection's filter with PATCH /collections/:collectionId.",
		});
	}
	const add = [...new Set(body.add ?? [])];
	const remove = new Set(body.remove ?? []);
	const both = add.find((id) => remove.has(id));
	if (both)
		apiError(400, "invalid_body", `Video ${both} is in both add and remove.`, { details: { id: both } });
	await checkVideosExist(db, add, "add");
	const members = await memberRows(db, current.id);
	const present = new Set(members.map((m) => m.videoId));
	const toAdd = add.filter((id) => !present.has(id));
	const toRemove = [...remove].filter((id) => present.has(id));
	if (members.length - toRemove.length + toAdd.length > MAX_COLLECTION_VIDEOS) {
		apiError(400, "invalid_body", `A collection holds at most ${MAX_COLLECTION_VIDEOS} videos.`);
	}
	let row = current;
	if (toAdd.length > 0 || toRemove.length > 0) {
		const now = Math.max(Date.now(), current.updatedAt + 1);
		const start = members.reduce((max, m) => Math.max(max, m.position + 1), 0);
		const statements: BatchItem<"sqlite">[] = [
			db.update(collections).set({ updatedAt: now }).where(eq(collections.id, current.id)),
			...addMemberStatements(db, current.id, toAdd, start, now),
		];
		for (const part of chunk(toRemove)) {
			statements.push(
				db
					.delete(collectionVideos)
					.where(and(eq(collectionVideos.collectionId, current.id), inArray(collectionVideos.videoId, part))),
			);
		}
		await runBatch(db, statements);
		row = await getCollectionOr404(db, current.id);
	}
	const collection = await shapeCollection(db, principal, row);
	if (row !== current) await emitCollection(c, "collection.updated", collection);
	setEtag(c, collection.etag);
	return c.json<{ collection: Collection }>({ collection });
});
