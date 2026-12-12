// Shots (list, tag) and the search index status of a video (read, rebuild).
// Key folder/kind constraints are enforced from the registry: every route
// names a video or a shot in its path (apps/worker/api/enforce.ts).
// The pipeline itself is apps/worker/media/index.
import { and, asc, eq, inArray } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { type Context, Hono } from "hono";
import {
	editShotTagsBody,
	MAX_SHOT_TAGS,
	reindexBody,
	type Shot,
	updateShotBody,
} from "#shared/operations/media-index.ts";
import type { Db, VideoRow } from "../db/client.ts";
import {
	mediaIndexRuns,
	type ShotTagRow,
	shotTags,
	type VideoShotRow,
	videoShots,
} from "../db/schema/media-index.ts";
import { projects, videos } from "../db/schema.ts";
import { emitEvent } from "../events/emit.ts";
import { type AppEnv, apiError } from "../http.ts";
import { enqueueIndex, INDEX_VERSION, loadRun, toMediaIndex } from "../media/index/runs.ts";
import { FRAME_WIDTH } from "../media/index/sampling.ts";
import { PREVIEW_TTL_MS, shotSpans } from "../media/index/shots.ts";
import { videoProvider } from "../video/select.ts";
import { getVideoOr404, parseBody, requireWrite, runBatch } from "./access.ts";
import {
	checkIfMatch,
	cursorOffset,
	etagOf,
	offsetPage,
	operationQuery,
	parseQuery,
	setEtag,
} from "./conventions.ts";

export const mediaIndexRoutes = new Hono<AppEnv>();

/** Signed stills for shots' frame times; nulls when the video can't be signed for. */
export async function shotThumbnails(env: Env, video: VideoRow, times: readonly (number | null)[]) {
	const out = new Map<number, string>();
	const wanted = [...new Set(times.filter((t): t is number => t !== null))];
	if (!video.muxPlaybackId || video.status !== "ready" || wanted.length === 0) return out;
	try {
		const signed = await videoProvider(env).signFrameUrls(
			video.muxPlaybackId,
			wanted.map((t) => ({ timeSeconds: t, width: FRAME_WIDTH })),
		);
		for (const frame of signed) out.set(frame.timeSeconds, frame.url);
	} catch (error) {
		console.error("shot thumbnail signing failed", video.id, error);
	}
	return out;
}

/** Shot preview URLs expire (Mux's after about a week): re-read the shots for any that have. */
async function refreshPreviews(
	env: Env,
	db: Db,
	video: VideoRow,
	rows: VideoShotRow[],
): Promise<VideoShotRow[]> {
	const now = Date.now();
	const stale = rows.filter((r) => r.previewUrl && (r.previewExpiresAt ?? 0) <= now);
	if (stale.length === 0 || !video.muxAssetId) return rows;
	try {
		const detector = videoProvider(env).shots;
		if (!detector) throw new Error("the video provider has no shot detection");
		const detection = await detector.get(video.muxAssetId);
		if (detection.status !== "completed" || !detection.shots) throw new Error(`shots ${detection.status}`);
		const spans = shotSpans(detection.shots, video.durationSeconds ?? 0);
		const byIdx = new Map(spans.map((s) => [s.idx, s.previewUrl]));
		const fresh = rows.map((r) =>
			r.assetId === video.muxAssetId && byIdx.has(r.idx)
				? { ...r, previewUrl: byIdx.get(r.idx) ?? null, previewExpiresAt: now + PREVIEW_TTL_MS }
				: r,
		);
		await runBatch(
			db,
			fresh
				.filter(
					(r) => stale.some((s) => s.id === r.id) && r.previewExpiresAt !== null && r.previewExpiresAt > now,
				)
				.map((r) =>
					db
						.update(videoShots)
						.set({ previewUrl: r.previewUrl, previewExpiresAt: r.previewExpiresAt })
						.where(eq(videoShots.id, r.id)),
				),
		);
		return fresh.map((r) => ((r.previewExpiresAt ?? 0) > now ? r : { ...r, previewUrl: null }));
	} catch (error) {
		console.warn("shot preview refresh failed", video.id, error);
		return rows.map((r) => ((r.previewExpiresAt ?? 0) > now ? r : { ...r, previewUrl: null }));
	}
}

export function toShot(row: VideoShotRow, tags: readonly ShotTagRow[], thumbnailUrl: string | null): Shot {
	const of = (kind: ShotTagRow["kind"]) =>
		tags
			.filter((t) => t.shotId === row.id && t.kind === kind)
			.sort(
				(a, b) => (b.score ?? 0) - (a.score ?? 0) || a.createdAt - b.createdAt || a.tag.localeCompare(b.tag),
			)
			.map((t) => t.tag);
	return {
		id: row.id,
		videoId: row.videoId,
		index: row.idx,
		start: row.startSeconds,
		end: row.endSeconds,
		thumbnailUrl,
		previewUrl: row.previewUrl,
		tags: of("tag"),
		people: of("person"),
		autoTags: of("auto"),
		updatedAt: row.updatedAt,
		etag: etagOf(row.updatedAt),
	};
}

async function tagsFor(db: Db, shotIds: readonly string[]): Promise<ShotTagRow[]> {
	if (shotIds.length === 0) return [];
	return await db
		.select()
		.from(shotTags)
		.where(inArray(shotTags.shotId, [...shotIds]))
		.all();
}

// GET /api/videos/:videoId/shots -> { data: Shot[], nextCursor }
mediaIndexRoutes.get("/videos/:videoId/shots", async (c) => {
	const db = c.get("db");
	const { limit, cursor } = parseQuery(c, operationQuery("shots.list")) as { limit: number; cursor?: string };
	const offset = cursorOffset(cursor);
	// The video (404), the page of shots and their tags (keyed by the page as a
	// subquery) in one batch.
	const videoId = c.req.param("videoId");
	const inVideo = eq(videoShots.videoId, videoId);
	const order = [asc(videoShots.startSeconds), asc(videoShots.id)];
	const [[video], rows, tags] = await db.batch([
		db.select().from(videos).where(eq(videos.id, videoId)).limit(1),
		db
			.select()
			.from(videoShots)
			.where(inVideo)
			.orderBy(...order)
			.limit(limit + 1)
			.offset(offset),
		db
			.select()
			.from(shotTags)
			.where(
				inArray(
					shotTags.shotId,
					db
						.select({ id: videoShots.id })
						.from(videoShots)
						.where(inVideo)
						.orderBy(...order)
						.limit(limit)
						.offset(offset),
				),
			),
	]);
	if (!video) apiError(404, "not_found", "Video not found.");
	const page = offsetPage(rows, limit, offset);
	const shots = await refreshPreviews(c.env, db, video, page.data);
	const thumbs = await shotThumbnails(
		c.env,
		video,
		shots.map((s) => s.frameSeconds),
	);
	c.header("Cache-Control", "private, no-store");
	return c.json({
		data: shots.map((s) =>
			toShot(s, tags, s.frameSeconds === null ? null : (thumbs.get(s.frameSeconds) ?? null)),
		),
		nextCursor: page.nextCursor,
	});
});

type LoadedShot = { shot: VideoShotRow; video: VideoRow; teamId: string; tags: ShotTagRow[] };

/** The shot, its video, the video's team and the shot's tags (two queries side by side). 404 if any is missing. */
async function loadShotOr404(db: Db, shotId: string): Promise<LoadedShot> {
	// Not db.batch: batched results are keyed by column name, and videos and
	// video_shots share several (id, created_at, ...).
	const [row, tags] = await Promise.all([
		db
			.select({ shot: videoShots, video: videos, teamId: projects.teamId })
			.from(videoShots)
			.innerJoin(videos, eq(videos.id, videoShots.videoId))
			.innerJoin(projects, eq(projects.id, videos.projectId))
			.where(eq(videoShots.id, shotId))
			.get(),
		db.select().from(shotTags).where(eq(shotTags.shotId, shotId)).all(),
	]);
	if (!row) apiError(404, "not_found", "Shot not found.");
	return { ...row, tags };
}

async function shotWithThumbnail(env: Env, video: VideoRow, row: VideoShotRow, tags: readonly ShotTagRow[]) {
	const thumbs = await shotThumbnails(env, video, [row.frameSeconds]);
	return toShot(row, tags, row.frameSeconds === null ? null : (thumbs.get(row.frameSeconds) ?? null));
}

/** After a tag write: read the shot back, emit video.shot.updated with previous, answer { shot }. */
async function finishShotWrite(c: Context<AppEnv>, loaded: LoadedShot, now: number) {
	const { shot, video, teamId } = loaded;
	const updated = { ...shot, updatedAt: now };
	const result = await shotWithThumbnail(c.env, video, updated, await tagsFor(c.get("db"), [shot.id]));
	emitEvent(c, {
		type: "video.shot.updated",
		teamId,
		folderId: video.projectId,
		videoId: video.id,
		data: { shot: { ...result, thumbnailUrl: null }, previous: toShot(shot, loaded.tags, null) },
	});
	setEtag(c, result.etag);
	return c.json({ shot: result });
}

const tagRow = (shot: VideoShotRow, kind: "tag" | "person", tag: string, createdAt: number) => ({
	shotId: shot.id,
	videoId: shot.videoId,
	kind,
	tag,
	tagKey: tag.toLowerCase(),
	score: null,
	createdAt,
});

// GET /api/shots/:shotId -> { shot }
mediaIndexRoutes.get("/shots/:shotId", async (c) => {
	const db = c.get("db");
	const { shot, video, tags } = await loadShotOr404(db, c.req.param("shotId"));
	const [fresh] = await refreshPreviews(c.env, db, video, [shot]);
	const result = await shotWithThumbnail(c.env, video, fresh ?? shot, tags);
	c.header("Cache-Control", "private, no-store");
	setEtag(c, result.etag);
	return c.json({ shot: result });
});

// PATCH /api/shots/:shotId { tags?, people? } -> { shot }
mediaIndexRoutes.patch("/shots/:shotId", async (c) => {
	const db = c.get("db");
	requireWrite(c.get("user"));
	const loaded = await loadShotOr404(db, c.req.param("shotId"));
	const { shot } = loaded;
	checkIfMatch(c, etagOf(shot.updatedAt));
	const body = await parseBody(c, updateShotBody);
	const now = Math.max(Date.now(), shot.updatedAt + 1);
	const replace = (kind: "tag" | "person", list: string[] | undefined) =>
		list === undefined
			? []
			: [
					db.delete(shotTags).where(and(eq(shotTags.shotId, shot.id), eq(shotTags.kind, kind))),
					// createdAt keeps the given order when read back.
					...list.map((tag, i) => db.insert(shotTags).values(tagRow(shot, kind, tag, now + i))),
				];
	await runBatch(db, [
		...replace("tag", body.tags),
		...replace("person", body.people),
		db.update(videoShots).set({ updatedAt: now }).where(eq(videoShots.id, shot.id)),
	]);
	return await finishShotWrite(c, loaded, now);
});

// PATCH /api/shots/:shotId/tags { addTags?, removeTags?, addPeople?, removePeople? } -> { shot }
mediaIndexRoutes.patch("/shots/:shotId/tags", async (c) => {
	const db = c.get("db");
	requireWrite(c.get("user"));
	const loaded = await loadShotOr404(db, c.req.param("shotId"));
	const { shot, tags } = loaded;
	checkIfMatch(c, etagOf(shot.updatedAt));
	const body = await parseBody(c, editShotTagsBody);
	const now = Math.max(Date.now(), shot.updatedAt + 1);
	const writes: BatchItem<"sqlite">[] = [];
	const plan = (kind: "tag" | "person", add: string[] = [], remove: string[] = []) => {
		const current = tags.filter((t) => t.kind === kind);
		const removing = new Set(remove.map((t) => t.toLowerCase()));
		const gone = current.filter((t) => removing.has(t.tagKey));
		const keep = new Set(current.filter((t) => !removing.has(t.tagKey)).map((t) => t.tagKey));
		const added: string[] = [];
		for (const tag of add) {
			const key = tag.toLowerCase();
			if (keep.has(key)) continue;
			keep.add(key);
			added.push(tag);
		}
		if (keep.size > MAX_SHOT_TAGS) {
			apiError(
				400,
				"invalid_body",
				`A shot holds at most ${MAX_SHOT_TAGS} ${kind === "tag" ? "tags" : "people"}; this would make ${keep.size}.`,
			);
		}
		if (gone.length > 0) {
			writes.push(
				db.delete(shotTags).where(
					and(
						eq(shotTags.shotId, shot.id),
						eq(shotTags.kind, kind),
						inArray(
							shotTags.tagKey,
							gone.map((t) => t.tagKey),
						),
					),
				),
			);
		}
		// A concurrent add of the same name wins quietly (same primary key).
		for (const [i, tag] of added.entries()) {
			writes.push(
				db
					.insert(shotTags)
					.values(tagRow(shot, kind, tag, now + i))
					.onConflictDoNothing(),
			);
		}
	};
	plan("tag", body.addTags, body.removeTags);
	plan("person", body.addPeople, body.removePeople);
	if (writes.length === 0) {
		const result = await shotWithThumbnail(c.env, loaded.video, shot, tags);
		setEtag(c, result.etag);
		return c.json({ shot: result });
	}
	await runBatch(db, [
		...writes,
		db.update(videoShots).set({ updatedAt: now }).where(eq(videoShots.id, shot.id)),
	]);
	return await finishShotWrite(c, loaded, now);
});

// GET /api/videos/:videoId/index -> { index: MediaIndex }
mediaIndexRoutes.get("/videos/:videoId/index", async (c) => {
	const db = c.get("db");
	const videoId = c.req.param("videoId");
	// The video (404) and its run in one batch: both keyed by the id.
	const [[video], [run]] = await db.batch([
		db.select({ id: videos.id }).from(videos).where(eq(videos.id, videoId)).limit(1),
		db.select().from(mediaIndexRuns).where(eq(mediaIndexRuns.videoId, videoId)).limit(1),
	]);
	if (!video) apiError(404, "not_found", "Video not found.");
	return c.json({ index: toMediaIndex(video.id, run) });
});

// POST /api/videos/:videoId/index { requestShots? } -> 202 { index: MediaIndex }
mediaIndexRoutes.post("/videos/:videoId/index", async (c) => {
	const db = c.get("db");
	requireWrite(c.get("user"));
	const video = await getVideoOr404(db, c.req.param("videoId"));
	const raw = await c.req.text();
	const body = raw.trim() ? await parseBody(c, reindexBody) : reindexBody.parse(undefined);
	if (video.status !== "ready" || !video.muxAssetId || !video.muxPlaybackId) {
		apiError(409, "not_ready", "This video isn't ready yet.");
	}
	const now = Date.now();
	await db
		.insert(mediaIndexRuns)
		.values({
			videoId: video.id,
			folderId: video.projectId,
			assetId: video.muxAssetId,
			indexVersion: INDEX_VERSION,
			generation: 1,
			status: "queued",
			shotsStatus: "pending",
			framesStatus: "pending",
			transcriptStatus: "pending",
			requestShots: body.requestShots,
			queuedAt: now,
			updatedAt: now,
		})
		.onConflictDoUpdate({
			target: mediaIndexRuns.videoId,
			set: { status: "queued", queuedAt: now, completedAt: null, error: null, updatedAt: now },
		})
		.run();
	const queued = await enqueueIndex(c.env, video.id, "reindex", {
		force: true,
		requestShots: body.requestShots,
	});
	if (!queued) apiError(500, "internal", "Couldn't queue the index. Try again.");
	return c.json({ index: toMediaIndex(video.id, await loadRun(db, video.id)) }, 202);
});
