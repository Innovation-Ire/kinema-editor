// Versions and variants of a cut's stack: list them grouped by version, add a
// version on top, add a variant beside one, and renumber versions. A stack's
// head (superseded_by_id NULL) is recomputed by stackHeadStatement at the end
// of every batch that changes the stack. Registry: shared/operations/videos.ts.
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { Hono } from "hono";
import {
	createVariantBody,
	createVersionBody,
	reorderVersionsBody,
	type VersionGroup,
} from "#shared/contract.ts";
import type { Db, VideoRow } from "../db/client.ts";
import { projects, videoFiles, videoLinks, videos } from "../db/schema.ts";
import { type AppEnv, apiError, newId } from "../http.ts";
import { getVideoOr404, parseBody, requireWrite } from "./access.ts";
import { setEtag } from "./conventions.ts";
import { hydrateVideo, hydrateVideos, shapeVideoPage, videoHydrationQueries } from "./mappers.ts";
import {
	emitVideoEvent,
	folderTeamId,
	isUniqueViolation,
	loadStack,
	signalVideosChanged,
	stackHeadStatement,
	toVersionGroups,
} from "./video-store.ts";

export const versionsRoutes = new Hono<AppEnv>();

/** Renumbering first moves every version above any real number, so no step trips the unique index. */
const RENUMBER_OFFSET = 1_000_000_000;

async function stackGroups(db: Db, stackId: string): Promise<VersionGroup[]> {
	return toVersionGroups(await hydrateVideos(db, await loadStack(db, stackId)));
}

async function stackHead(db: Db, stackId: string): Promise<{ id: string; projectId: string } | undefined> {
	return db
		.select({ id: videos.id, projectId: videos.projectId })
		.from(videos)
		.where(and(eq(videos.versionStackId, stackId), isNull(videos.supersededById)))
		.get();
}

/**
 * The folder of `videoId`, read when the batch runs: NULL (so the NOT NULL
 * constraint rolls the batch back) if the video or its folder was deleted
 * after the handler loaded it.
 */
function sameFolderAs(videoId: string) {
	return sql`(select p.id from projects p where p.id = (select v.project_id from videos v where v.id = ${videoId}))`;
}

/** After a failed insert: 404 when the base video or its folder went away meanwhile. */
async function notFoundIfGone(db: Db, row: VideoRow): Promise<void> {
	const still = await db
		.select({ id: videos.id })
		.from(videos)
		.innerJoin(projects, eq(projects.id, videos.projectId))
		.where(eq(videos.id, row.id))
		.get();
	if (!still) apiError(404, "not_found", "Video not found.");
}

// GET /videos/:videoId/versions
versionsRoutes.get("/videos/:videoId/versions", async (c) => {
	const db = c.var.db;
	// The stack straight from the video id, shaped in the same round trip (its
	// files, comment counts and uploaders keyed by the same stack as a
	// subquery); no rows means no such video.
	const inStack = eq(
		videos.versionStackId,
		sql`(select v.version_stack_id from videos v where v.id = ${c.req.param("videoId")})`,
	);
	const [stack, files, counts, uploaders] = await db.batch([
		db
			.select()
			.from(videos)
			.where(inStack)
			.orderBy(asc(videos.versionNumber), asc(videos.createdAt), sql`videos.rowid`),
		...videoHydrationQueries(db, db.select({ id: videos.id }).from(videos).where(inStack)),
	]);
	if (stack.length === 0) apiError(404, "not_found", "Video not found.");
	return c.json({ data: toVersionGroups(shapeVideoPage(stack, files, counts, uploaders)), nextCursor: null });
});

// POST /videos/:videoId/versions
versionsRoutes.post("/videos/:videoId/versions", async (c) => {
	const { db, user } = c.var;
	requireWrite(user);
	const row = await getVideoOr404(db, c.req.param("videoId"));
	if (row.kind !== "cut") {
		apiError(400, "invalid_version", "Only cuts have versions.", {
			hint: "Create a new raw clip with POST /videos.",
		});
	}
	const body = await parseBody(c, createVersionBody);
	const stackId = row.versionStackId;
	const headBefore = await stackHead(db, stackId);
	const head = headBefore
		? ((await db.select().from(videos).where(eq(videos.id, headBefore.id)).get()) ?? row)
		: row;

	// Adapted from pingdotgg/lawn (MIT), convex/videos.ts version stacks. One
	// batch (one transaction) whose statements read the rows as they are when
	// it runs: the version number is the stack's max + 1 at insert time, so
	// concurrent new versions can't share a number; the links come from the
	// head at that moment; then the head moves to the new version.
	const id = newId();
	const now = Date.now();
	try {
		await db.batch([
			db.insert(videos).values({
				id,
				projectId: sameFolderAs(row.id),
				kind: "cut",
				title: body.title ?? head.title,
				metadata: head.metadata,
				description: body.description ?? null,
				status: "uploading",
				workflowStatus: "review",
				resolutionTier: body.resolutionTier ?? head.resolutionTier,
				versionStackId: stackId,
				versionNumber: sql`coalesce((select max(v.version_number) from videos v where v.version_stack_id = ${stackId}), 0) + 1`,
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
			// A new version keeps the raw clips the current head was cut from.
			db.insert(videoLinks).select(
				sql`select ${id}, l.raw_id, ${now} from video_links l where l.cut_id = (
						select h.id from videos h
						where h.version_stack_id = ${stackId} and h.superseded_by_id is null and h.id != ${id} limit 1)`,
			),
			stackHeadStatement(db, stackId),
		]);
	} catch (error) {
		await notFoundIfGone(db, row);
		throw error;
	}

	const created = await getVideoOr404(db, id);
	const teamId = await folderTeamId(db, created.projectId);
	signalVideosChanged(c, teamId, [created, ...(headBefore ? [headBefore] : [])]);
	await emitVideoEvent(c, created, "video.created", { versionOf: row.id });
	const video = await hydrateVideo(db, created);
	setEtag(c, video.etag);
	return c.json({ video }, 201);
});

// POST /videos/:videoId/variants
versionsRoutes.post("/videos/:videoId/variants", async (c) => {
	const { db, user } = c.var;
	requireWrite(user);
	const row = await getVideoOr404(db, c.req.param("videoId"));
	// Variants are alternatives of a cut's revision; raw clips are single videos.
	if (row.kind !== "cut") {
		apiError(400, "invalid_version", "Only cuts have variants.", {
			hint: "Create a new raw clip with POST /videos.",
		});
	}
	const body = await parseBody(c, createVariantBody);
	const stackId = row.versionStackId;
	const headBefore = await stackHead(db, stackId);

	const id = newId();
	const now = Date.now();
	try {
		await db.batch([
			db.insert(videos).values({
				id,
				projectId: sameFolderAs(row.id),
				kind: "cut",
				title: body.title ?? row.title,
				metadata: row.metadata,
				description: body.description ?? null,
				status: "uploading",
				workflowStatus: "review",
				resolutionTier: body.resolutionTier ?? row.resolutionTier,
				versionStackId: stackId,
				// Read at batch time, so a concurrent reorder can't split the variant from its version.
				versionNumber: sql`(select v.version_number from videos v where v.id = ${row.id})`,
				variant: body.variant,
				picked: false,
				uploadedById: user.id,
				createdAt: now,
				updatedAt: now,
			}),
			db.insert(videoFiles).values([
				{ videoId: id, role: "source", status: "missing", updatedAt: now },
				{ videoId: id, role: "proxy", status: "missing", updatedAt: now },
			]),
			// The new look starts from the same footage as the one it sits beside.
			db
				.insert(videoLinks)
				.select(sql`select ${id}, l.raw_id, ${now} from video_links l where l.cut_id = ${row.id}`),
			stackHeadStatement(db, stackId),
		]);
	} catch (error) {
		if (isUniqueViolation(error)) {
			apiError(
				409,
				"variant_exists",
				`Version ${row.versionNumber} already has a variant named "${body.variant}".`,
			);
		}
		await notFoundIfGone(db, row);
		throw error;
	}

	const created = await getVideoOr404(db, id);
	const headAfter = await stackHead(db, stackId);
	const teamId = await folderTeamId(db, created.projectId);
	signalVideosChanged(c, teamId, [
		created,
		...(headBefore && headBefore.id !== headAfter?.id ? [headBefore] : []),
	]);
	await emitVideoEvent(c, created, "video.variant.created", { variantOf: row.id });
	const video = await hydrateVideo(db, created);
	setEtag(c, video.etag);
	return c.json({ video }, 201);
});

// PATCH /videos/:videoId/versions
versionsRoutes.patch("/videos/:videoId/versions", async (c) => {
	const { db, user } = c.var;
	requireWrite(user);
	const row = await getVideoOr404(db, c.req.param("videoId"));
	const { order } = await parseBody(c, reorderVersionsBody);
	const stackId = row.versionStackId;
	const stack = await loadStack(db, stackId);
	const numberOf = new Map(stack.map((v) => [v.id, v.versionNumber]));
	const versionCount = new Set(stack.map((v) => v.versionNumber)).size;

	const oldNumbers: number[] = [];
	for (const id of order) {
		const n = numberOf.get(id);
		if (n === undefined) apiError(400, "invalid_order", `${id} isn't a video of this stack.`);
		if (oldNumbers.includes(n)) apiError(400, "invalid_order", `Version ${n} is listed more than once.`);
		oldNumbers.push(n);
	}
	if (oldNumbers.length !== versionCount) {
		apiError(
			400,
			"invalid_order",
			`List every version of the stack exactly once (${versionCount} versions, got ${oldNumbers.length}).`,
		);
	}

	const changed = oldNumbers.some((n, i) => n !== i + 1);
	if (changed) {
		const before = await stackGroups(db, stackId);
		const headBefore = await stackHead(db, stackId);
		const mapping = JSON.stringify(
			Object.fromEntries(oldNumbers.map((n, i) => [String(n + RENUMBER_OFFSET), i + 1])),
		);
		const now = Date.now();
		try {
			await db.batch([
				db
					.update(videos)
					.set({ versionNumber: sql`${videos.versionNumber} + ${RENUMBER_OFFSET}` })
					.where(eq(videos.versionStackId, stackId)),
				// A version added since the stack was read maps to NULL: NOT NULL rolls the batch back.
				db
					.update(videos)
					.set({
						versionNumber: sql`(select cast(j.value as integer) from json_each(${mapping}) j where j.key = cast(videos.version_number as text))`,
						updatedAt: now,
					})
					.where(eq(videos.versionStackId, stackId)),
				stackHeadStatement(db, stackId),
			]);
		} catch (error) {
			const current = await loadStack(db, stackId);
			if (current.length !== stack.length || current.some((v) => numberOf.get(v.id) !== v.versionNumber)) {
				apiError(409, "conflict", "The stack changed while reordering it.", {
					hint: "GET /videos/:id/versions again and send the new order.",
				});
			}
			throw error;
		}

		const updated = await getVideoOr404(db, row.id);
		const teamId = await folderTeamId(db, updated.projectId);
		const after = await loadStack(db, stackId);
		signalVideosChanged(c, teamId, [...after, ...(headBefore ? [headBefore] : [])]);
		await emitVideoEvent(c, updated, "video.updated", {
			order,
			previous: { order: before.map((g) => g.variants[0]?.id).filter((id) => id !== undefined) },
		});
	}
	return c.json({ data: await stackGroups(db, stackId), nextCursor: null });
});
