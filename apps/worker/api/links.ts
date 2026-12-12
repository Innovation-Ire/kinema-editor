// Links between a cut (one version) and the raw clips it was edited from:
// list, replace, add one, remove one. A link always joins a cut and a raw
// clip in the same team. Callers only ever see (and replace) the links to
// videos inside their key's folders and kinds. Registry:
// shared/operations/videos.ts.
import { and, eq, inArray } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { Context } from "hono";
import { Hono } from "hono";
import type { z } from "zod";
import { type ListResponse, setLinksBody, type Video } from "#shared/contract.ts";
import type { linksQuery } from "#shared/operations/videos.ts";
import type { Db, VideoRow } from "../db/client.ts";
import { projects, videoLinks, videos } from "../db/schema.ts";
import { Wave } from "../db/wave.ts";
import { type AppEnv, apiError } from "../http.ts";
import { chunk, getVideoOr404, parseBody, requireWrite, runBatch } from "./access.ts";
import { cursorOffset, offsetPage, operationQuery, parseQuery } from "./conventions.ts";
import { hydrateVideos, shapeVideoPage } from "./mappers.ts";
import {
	emitVideoEvent,
	folderTeamId,
	linkedFromRows,
	linkedVideoRows,
	linkedVideosQueries,
	signalVideosChanged,
} from "./video-store.ts";

export const linksRoutes = new Hono<AppEnv>();

/** Upper bound for the "whole list" responses of the write routes. */
const FULL_LIST_MAX = 5000;

function linkColumns(row: Pick<VideoRow, "kind">) {
	return row.kind === "cut"
		? { own: videoLinks.cutId, other: videoLinks.rawId }
		: { own: videoLinks.rawId, other: videoLinks.cutId };
}

function linkRow(row: VideoRow, otherId: string, now: number) {
	return row.kind === "cut"
		? { cutId: row.id, rawId: otherId, createdAt: now }
		: { cutId: otherId, rawId: row.id, createdAt: now };
}

/** Every video linked to `row`, visible or not (ids only). */
async function allLinkIds(db: Db, row: VideoRow): Promise<string[]> {
	const { own, other } = linkColumns(row);
	const rows = await db.select({ id: other }).from(videoLinks).where(eq(own, row.id));
	return rows.map((r) => r.id);
}

/** The caller's whole visible list, as the write routes return it. */
async function fullList(c: Context<AppEnv>, row: VideoRow): Promise<ListResponse<Video>> {
	const rows = await linkedVideoRows(c.var.db, c.var.principal, row, FULL_LIST_MAX);
	return { data: await hydrateVideos(c.var.db, rows), nextCursor: null };
}

/** 400 invalid_link unless every other video is of the opposite kind, not `row` itself, and in the same team. */
async function requireLinkable(db: Db, row: VideoRow, others: readonly VideoRow[]): Promise<void> {
	if (others.some((o) => o.id === row.id))
		apiError(400, "invalid_link", "A video can't be linked to itself.");
	const otherKind = row.kind === "cut" ? "raw" : "cut";
	if (others.some((o) => o.kind !== otherKind)) {
		apiError(
			400,
			"invalid_link",
			row.kind === "cut" ? "A cut can only link to raw clips." : "A raw clip can only link to cuts.",
		);
	}
	const folderTeams = new Map<string, string>();
	for (const part of chunk([...new Set([row.projectId, ...others.map((o) => o.projectId)])])) {
		const found = await db
			.select({ id: projects.id, teamId: projects.teamId })
			.from(projects)
			.where(inArray(projects.id, part));
		for (const f of found) folderTeams.set(f.id, f.teamId);
	}
	const team = folderTeams.get(row.projectId);
	if (!team || others.some((o) => folderTeams.get(o.projectId) !== team)) {
		apiError(400, "invalid_link", "Linked videos must be in the same team.");
	}
}

/** Event and realtime signals after links changed. */
async function announce(
	c: Context<AppEnv>,
	row: VideoRow,
	previousIds: readonly string[],
	changedIds: readonly string[],
): Promise<void> {
	const db = c.var.db;
	const teamId = await folderTeamId(db, row.projectId);
	const changed: VideoRow[] = [];
	for (const part of chunk(changedIds))
		changed.push(...(await db.select().from(videos).where(inArray(videos.id, part))));
	signalVideosChanged(c, teamId, [row, ...changed]);
	await emitVideoEvent(c, row, "video.updated", {
		linkIds: await allLinkIds(db, row),
		previous: { linkIds: previousIds },
	});
}

// GET /videos/:videoId/links
linksRoutes.get("/videos/:videoId/links", async (c) => {
	const { db, principal } = c.var;
	const query = parseQuery(c, operationQuery("links.list")) as z.output<typeof linksQuery>;
	const offset = cursorOffset(query.cursor);
	// The video (for the 404), its links and their shaping, by id alone: one batch.
	const videoId = c.req.param("videoId");
	const wave = new Wave(db);
	const found = wave.add(db.select({ id: videos.id }).from(videos).where(eq(videos.id, videoId)).limit(1));
	const linked = wave.addAll(linkedVideosQueries(db, principal, videoId, query.limit + 1, offset));
	await wave.run();
	if (!found()[0]) apiError(404, "not_found", "Video not found.");
	const { rows, files, counts, uploaders } = linkedFromRows(linked());
	const page = offsetPage(rows, query.limit, offset);
	return c.json({ data: shapeVideoPage(page.data, files, counts, uploaders), nextCursor: page.nextCursor });
});

// PUT /videos/:videoId/links
linksRoutes.put("/videos/:videoId/links", async (c) => {
	const { db, user, principal } = c.var;
	requireWrite(user);
	const row = await getVideoOr404(db, c.req.param("videoId"));
	const { videoIds } = await parseBody(c, setLinksBody);
	const wanted = [...new Set(videoIds)];

	const targets: VideoRow[] = [];
	for (const part of chunk(wanted))
		targets.push(...(await db.select().from(videos).where(inArray(videos.id, part))));
	if (targets.length !== wanted.length) {
		const found = new Set(targets.map((t) => t.id));
		apiError(400, "invalid_link", "Some of those videos don't exist.", {
			details: { missingIds: wanted.filter((id) => !found.has(id)) },
		});
	}
	await requireLinkable(db, row, targets);

	const existing = await allLinkIds(db, row);
	// A key limited to some folders or kinds replaces only the links it can see; the rest stay.
	const replaceable = new Set(
		(await linkedVideoRows(db, principal, row, Number.MAX_SAFE_INTEGER)).map((v) => v.id),
	);
	const wantedSet = new Set(wanted);
	const existingSet = new Set(existing);
	const toRemove = existing.filter((id) => replaceable.has(id) && !wantedSet.has(id));
	const toAdd = wanted.filter((id) => !existingSet.has(id));

	if (toRemove.length > 0 || toAdd.length > 0) {
		const { own, other } = linkColumns(row);
		const now = Date.now();
		const statements: BatchItem<"sqlite">[] = [];
		for (const part of chunk(toRemove)) {
			statements.push(db.delete(videoLinks).where(and(eq(own, row.id), inArray(other, part))));
		}
		for (const part of chunk(toAdd, 30)) {
			statements.push(
				db
					.insert(videoLinks)
					.values(part.map((id) => linkRow(row, id, now)))
					.onConflictDoNothing(),
			);
		}
		await runBatch(db, statements);
		await announce(c, row, existing, [...toRemove, ...toAdd]);
	}
	return c.json(await fullList(c, row));
});

// POST /videos/:videoId/links/:otherId
linksRoutes.post("/videos/:videoId/links/:otherId", async (c) => {
	const { db, user } = c.var;
	requireWrite(user);
	const row = await getVideoOr404(db, c.req.param("videoId"));
	const other = await getVideoOr404(db, c.req.param("otherId"));
	await requireLinkable(db, row, [other]);
	const previous = await allLinkIds(db, row);
	const inserted = await db
		.insert(videoLinks)
		.values(linkRow(row, other.id, Date.now()))
		.onConflictDoNothing()
		.returning();
	if (inserted.length > 0) await announce(c, row, previous, [other.id]);
	return c.json(await fullList(c, row));
});

// DELETE /videos/:videoId/links/:otherId
linksRoutes.delete("/videos/:videoId/links/:otherId", async (c) => {
	const { db, user } = c.var;
	requireWrite(user);
	const row = await getVideoOr404(db, c.req.param("videoId"));
	const other = await getVideoOr404(db, c.req.param("otherId"));
	const previous = await allLinkIds(db, row);
	const { own, other: otherColumn } = linkColumns(row);
	const removed = await db
		.delete(videoLinks)
		.where(and(eq(own, row.id), eq(otherColumn, other.id)))
		.returning();
	if (removed.length > 0) await announce(c, row, previous, [other.id]);
	return c.json(await fullList(c, row));
});
