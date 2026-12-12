// The indexing pipeline for one video, run from the kinema-index queue
// (apps/worker/media/index/queue.ts). Steps, each idempotent and resumable:
//
// 1. shots: Mux shot detection -> video_shots (manual tags carried over from
//    the shots they replace).
// 2. frames: ~3 frames a minute within Mux's thumbnail budget
//    (sampling.ts), cached in R2 at index/<videoId>/<assetId>/<t>.jpg,
//    embedded with each shot's contact sheet, auto-tagged (labels.ts), and
//    upserted to Vectorize. Waits for step 1 (shots decide the times).
// 3. transcript: Mux's generated captions in 30 s chunks, embedded.
//
// A run belongs to (asset, INDEX_VERSION). A new asset (re-encode), a new
// version or a forced re-index starts a new generation; each step deletes the
// previous generation's vectors and rows once its own are in. While Mux is
// still generating shots or captions the run waits: one delayed re-check is
// scheduled per video (next_wake_at), backing off to 5 minutes, and webhooks
// wake it sooner. After MAX_WAITS re-checks, shots are given up on (frames
// are then sampled evenly) and a missing transcript leaves the run `partial`
// until a later trigger (Mux's track.ready webhook) completes it.
import { and, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import type { IndexStepState } from "#shared/operations/media-index.ts";
import { chunk, runBatch } from "../../api/access.ts";
import { indexTranscript, loadTranscript } from "../../api/agent-media.ts";
import { hydrateVideo } from "../../api/mappers.ts";
import type { Db, VideoRow } from "../../db/client.ts";
import {
	type MediaIndexRunRow,
	mediaIndexRuns,
	shotTags,
	transcriptChunks,
	type VideoShotRow,
	videoFrames,
	videoShots,
} from "../../db/schema/media-index.ts";
import { projects, videos } from "../../db/schema.ts";
import { emitEventFromEnv } from "../../events/emit.ts";
import { newId } from "../../http.ts";
import type { ShotDetection } from "../../video/provider.ts";
import { videoProvider } from "../../video/select.ts";
import { chunkTranscript } from "./chunks.ts";
import type { Image, IndexVector, MediaIndexDeps } from "./deps.ts";
import { type LabelScore, labelVectors, mergeLabels, tagImage } from "./labels.ts";
import {
	frameKey,
	framePrefix,
	frameVectorId,
	INDEX_VERSION,
	type IndexJob,
	shotVectorId,
	speechVectorId,
	toMediaIndex,
} from "./runs.ts";
import { FRAME_WIDTH, sampleFrameTimes, shotAt } from "./sampling.ts";
import { inheritFrom, PREVIEW_TTL_MS, shotSpans } from "./shots.ts";

/** A consumer holds a run this long (a queue invocation's wall-clock limit). */
export const LEASE_MS = 15 * 60 * 1000;
/** Delayed re-checks before giving up on shots and captions (~70 minutes in all). */
export const MAX_WAITS = 16;
/** Contact sheets embedded per video (longest shots first); each is ~300 KB. */
export const MAX_SHOT_SHEETS = 60;
/** Thumbnails fetched from Mux at once. */
const FETCH_CONCURRENCY = 4;

/** Delay before re-check `waits` (0-based): 30 s doubling to 5 minutes. */
export function waitDelaySeconds(waits: number): number {
	return Math.min(300, 30 * 2 ** waits);
}

/** Mux said "slow down" (429): retry the whole job later. */
export class RetryLaterError extends Error {}

export type JobOutcome =
	| { kind: "done"; status: MediaIndexRunRow["status"] }
	| { kind: "wait"; delaySeconds: number }
	| { kind: "busy" }
	| { kind: "skipped"; reason: string };

type ReadyVideo = VideoRow & { muxAssetId: string; muxPlaybackId: string };

type Context = {
	env: Env;
	db: Db;
	deps: MediaIndexDeps;
	video: ReadyVideo;
	teamId: string;
	run: MediaIndexRunRow;
	now: number;
	/** Out of re-checks: stop waiting on Mux. */
	exhausted: boolean;
};

const isTerminal = (state: IndexStepState) =>
	state === "done" || state === "unavailable" || state === "failed";

async function setRun(ctx: Context, patch: Partial<MediaIndexRunRow>): Promise<void> {
	ctx.run = { ...ctx.run, ...patch, updatedAt: Date.now() };
	await ctx.db
		.update(mediaIndexRuns)
		.set({ ...patch, updatedAt: ctx.run.updatedAt })
		.where(eq(mediaIndexRuns.videoId, ctx.run.videoId))
		.run();
}

/** Holds the run for this consumer; null when another holds it. Creates the row on first sight. */
async function claimRun(
	db: Db,
	video: ReadyVideo,
	job: IndexJob,
	now: number,
): Promise<MediaIndexRunRow | null> {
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
			requestShots: job.requestShots ?? false,
			queuedAt: now,
			updatedAt: now,
		})
		.onConflictDoNothing()
		.run();
	const claimed = await db
		.update(mediaIndexRuns)
		.set({ leaseUntil: now + LEASE_MS })
		.where(
			and(
				eq(mediaIndexRuns.videoId, video.id),
				or(isNull(mediaIndexRuns.leaseUntil), lt(mediaIndexRuns.leaseUntil, now)),
			),
		)
		.returning()
		.get();
	return claimed ?? null;
}

/** Starts a new generation when the asset, the version or a forced re-index says so. */
async function maybeReset(ctx: Context, job: IndexJob): Promise<void> {
	const { run, video } = ctx;
	const fresh =
		run.assetId !== video.muxAssetId ||
		run.indexVersion !== INDEX_VERSION ||
		run.folderId !== video.projectId;
	const forced = job.force === true && run.startedAt !== null;
	if (!fresh && !forced) {
		if (job.requestShots && !run.requestShots) {
			await setRun(ctx, {
				requestShots: true,
				...(run.shotsStatus === "unavailable" ? { shotsStatus: "pending", framesStatus: "pending" } : {}),
			});
		}
		return;
	}
	await setRun(ctx, {
		folderId: video.projectId,
		assetId: video.muxAssetId,
		indexVersion: INDEX_VERSION,
		generation: run.generation + 1,
		status: "queued",
		shotsStatus: "pending",
		framesStatus: "pending",
		transcriptStatus: "pending",
		requestShots: run.requestShots || job.requestShots === true,
		error: null,
		nextWakeAt: null,
		queuedAt: ctx.now,
		startedAt: null,
		completedAt: null,
	});
}

// ---------------------------------------------------------------------------
// Step 1: shots

async function shotsStep(ctx: Context): Promise<void> {
	const { env, video } = ctx;
	// A provider without shot detection: frames are sampled evenly (below).
	const detector = videoProvider(env).shots;
	let shots: ShotDetection = detector
		? await detector.get(video.muxAssetId)
		: { status: "none", shots: null };
	if (detector && shots.status === "none" && ctx.run.requestShots) {
		shots = await detector.request(video.muxAssetId);
	}
	if (shots.status === "completed" && shots.shots) {
		const count = await writeShots(ctx, shotSpans(shots.shots, video.durationSeconds ?? 0));
		await setRun(ctx, { shotsStatus: "done", shotCount: count });
		return;
	}
	if (shots.status === "pending" && !ctx.exhausted) {
		await setRun(ctx, { shotsStatus: "waiting" });
		return;
	}
	// Never requested, skipped, errored or deleted, or we gave up waiting: sample evenly.
	await setRun(ctx, { shotsStatus: "unavailable", shotCount: await currentShotCount(ctx) });
}

async function currentShotCount(ctx: Context): Promise<number> {
	const row = await ctx.db
		.select({ n: sql<number>`count(*)` })
		.from(videoShots)
		.where(eq(videoShots.videoId, ctx.video.id))
		.get();
	return row?.n ?? 0;
}

/**
 * Replaces the video's shots with `spans`. Same asset and same boundaries:
 * rows are kept (ids, tags) and only their previews refreshed. Otherwise new
 * rows inherit manual tags and people from the old shot they overlap most,
 * and the old rows, tags and shot vectors go.
 */
async function writeShots(
	ctx: Context,
	spans: { idx: number; start: number; end: number; previewUrl: string | null }[],
): Promise<number> {
	const { db, video, now } = ctx;
	const previous = await db
		.select()
		.from(videoShots)
		.where(eq(videoShots.videoId, video.id))
		.orderBy(videoShots.startSeconds)
		.all();
	const sameAsset = previous.filter((s) => s.assetId === video.muxAssetId);
	const unchanged =
		sameAsset.length === spans.length &&
		sameAsset.length === previous.length &&
		spans.every((span) => {
			const row = sameAsset.find((s) => s.idx === span.idx);
			return (
				row && Math.abs(row.startSeconds - span.start) < 0.01 && Math.abs(row.endSeconds - span.end) < 0.01
			);
		});
	if (unchanged) {
		await runBatch(
			db,
			spans.map((span) =>
				db
					.update(videoShots)
					.set({ previewUrl: span.previewUrl, previewExpiresAt: now + PREVIEW_TTL_MS, updatedAt: now })
					.where(
						and(
							eq(videoShots.videoId, video.id),
							eq(videoShots.assetId, video.muxAssetId),
							eq(videoShots.idx, span.idx),
						),
					),
			),
		);
		return spans.length;
	}

	const rows: VideoShotRow[] = spans.map((span) => ({
		id: `sh_${newId()}`,
		videoId: video.id,
		assetId: video.muxAssetId,
		generation: ctx.run.generation,
		idx: span.idx,
		startSeconds: span.start,
		endSeconds: span.end,
		previewUrl: span.previewUrl,
		previewExpiresAt: span.previewUrl ? now + PREVIEW_TTL_MS : null,
		frameSeconds: null,
		vectorId: null,
		createdAt: now,
		updatedAt: now,
	}));
	const oldTags =
		previous.length > 0
			? await db
					.select()
					.from(shotTags)
					.where(and(eq(shotTags.videoId, video.id), inArray(shotTags.kind, ["tag", "person"])))
					.all()
			: [];
	const parents = inheritFrom(
		previous.map((s) => ({ start: s.startSeconds, end: s.endSeconds })),
		rows.map((s) => ({ start: s.startSeconds, end: s.endSeconds })),
	);
	const inherited = rows.flatMap((row, i) => {
		const parent = previous[parents[i] ?? -1];
		if (!parent) return [];
		return oldTags
			.filter((t) => t.shotId === parent.id)
			.map((t) => ({ ...t, shotId: row.id, createdAt: now }));
	});
	const oldVectors = previous.map((s) => s.vectorId).filter((id): id is string => !!id);
	const oldIds = previous.map((s) => s.id);
	await runBatch(db, [
		...chunk(oldIds).flatMap((part) => [
			db.delete(shotTags).where(inArray(shotTags.shotId, part)),
			db.delete(videoShots).where(inArray(videoShots.id, part)),
		]),
		...chunk(rows, 7).map((part) => db.insert(videoShots).values(part)),
		...chunk(inherited, 14).map((part) => db.insert(shotTags).values(part).onConflictDoNothing()),
	]);
	if (oldVectors.length > 0) await ctx.deps.deleteByIds(oldVectors);
	return rows.length;
}

// ---------------------------------------------------------------------------
// Step 2: frames

/** Thumbnail bytes for each time: from the R2 cache, else from Mux (then cached). */
async function loadFrames(ctx: Context, times: number[]): Promise<Map<number, Image>> {
	const { env, video } = ctx;
	const out = new Map<number, Image>();
	const missing: number[] = [];
	const cached = new Set<string>();
	let cursor: string | undefined;
	do {
		const page = await env.BUCKET.list({ prefix: `${framePrefix(video.id)}${video.muxAssetId}/`, cursor });
		for (const object of page.objects) cached.add(object.key);
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	for (const t of times) {
		const key = frameKey(video.id, video.muxAssetId, t);
		const object = cached.has(key) ? await env.BUCKET.get(key) : null;
		if (object) out.set(t, { bytes: await object.arrayBuffer(), mime: "image/jpeg" });
		else missing.push(t);
	}
	if (missing.length === 0) return out;
	const signed = await videoProvider(env).signFrameUrls(
		video.muxPlaybackId,
		missing.map((t) => ({ timeSeconds: t, width: FRAME_WIDTH })),
	);
	let next = 0;
	const worker = async () => {
		while (next < signed.length) {
			const frame = signed[next++];
			if (!frame) continue;
			const res = await fetch(frame.url);
			if (res.status === 429) throw new RetryLaterError("Mux thumbnails are rate limited (429).");
			if (!res.ok) {
				// One bad frame shouldn't sink the video; it's simply not indexed.
				console.warn("media index: thumbnail failed", video.id, frame.timeSeconds, res.status);
				await res.body?.cancel();
				continue;
			}
			const bytes = await res.arrayBuffer();
			await env.BUCKET.put(frameKey(video.id, video.muxAssetId, frame.timeSeconds), bytes, {
				httpMetadata: { contentType: "image/jpeg" },
			});
			out.set(frame.timeSeconds, { bytes, mime: "image/jpeg" });
		}
	};
	await Promise.all(Array.from({ length: Math.min(FETCH_CONCURRENCY, signed.length) }, worker));
	return out;
}

/** Contact sheets of the longest shots, for shots whose preview URL is still good. */
async function loadSheets(ctx: Context, shots: VideoShotRow[]): Promise<Map<string, Image>> {
	const out = new Map<string, Image>();
	const usable = shots
		.filter((s) => s.previewUrl && (s.previewExpiresAt ?? 0) > ctx.now)
		.sort((a, b) => b.endSeconds - b.startSeconds - (a.endSeconds - a.startSeconds))
		.slice(0, MAX_SHOT_SHEETS);
	for (const shot of usable) {
		try {
			const res = await fetch(shot.previewUrl ?? "");
			if (!res.ok) {
				await res.body?.cancel();
				continue;
			}
			out.set(shot.id, { bytes: await res.arrayBuffer(), mime: "image/webp" });
		} catch (error) {
			console.warn("media index: contact sheet failed", shot.id, error);
		}
	}
	return out;
}

async function framesStep(ctx: Context): Promise<void> {
	const { db, deps, video, run, now } = ctx;
	const generation = run.generation;
	const duration = video.durationSeconds ?? 0;
	const shots =
		run.shotsStatus === "done"
			? await db
					.select()
					.from(videoShots)
					.where(and(eq(videoShots.videoId, video.id), eq(videoShots.assetId, video.muxAssetId)))
					.orderBy(videoShots.idx)
					.all()
			: [];
	const spans = shots.map((s) => ({ start: s.startSeconds, end: s.endSeconds }));
	const times = sampleFrameTimes(duration, spans);
	const frames = await loadFrames(ctx, times);
	const sheets = await loadSheets(ctx, shots);

	const frameTimes = times.filter((t) => frames.has(t));
	const sheetShots = shots.filter((s) => sheets.has(s.id));
	const [frameVectors, sheetVectors, labels] = await Promise.all([
		frameTimes.length > 0 ? deps.embedImages(frameTimes.map((t) => frames.get(t) as Image)) : [],
		sheetShots.length > 0 ? deps.embedImages(sheetShots.map((s) => sheets.get(s.id) as Image)) : [],
		labelVectors(deps),
	]);

	const folderId = video.projectId;
	const vectors: IndexVector[] = [];
	const frameRows = frameTimes.map((t, n) => {
		const values = frameVectors[n] ?? [];
		const id = frameVectorId(video.id, generation, n);
		vectors.push({
			id,
			values,
			metadata: { kind: "frame", folderId, videoId: video.id, source: "mux_thumbnail", t },
		});
		const shot = shots[shotAt(spans, t)];
		return {
			videoId: video.id,
			generation,
			assetId: video.muxAssetId,
			seconds: t,
			shotId: shot?.id ?? null,
			r2Key: frameKey(video.id, video.muxAssetId, t),
			vectorId: id,
			labels: tagImage(values, labels),
			createdAt: now,
		};
	});
	const shotLabels = new Map<string, LabelScore[][]>();
	for (const row of frameRows) {
		if (row.shotId) shotLabels.set(row.shotId, [...(shotLabels.get(row.shotId) ?? []), row.labels]);
	}
	const shotVectorIds = new Map<string, string>();
	sheetShots.forEach((shot, n) => {
		const values = sheetVectors[n] ?? [];
		const id = shotVectorId(video.id, generation, shot.idx);
		shotVectorIds.set(shot.id, id);
		vectors.push({
			id,
			values,
			metadata: {
				kind: "shot",
				folderId,
				videoId: video.id,
				source: "mux_shot_preview",
				t: shot.startSeconds,
			},
		});
		shotLabels.set(shot.id, [...(shotLabels.get(shot.id) ?? []), tagImage(values, labels)]);
	});

	await deps.upsert(ctx.teamId, vectors);

	// Rows: this generation's frames (replacing any from a retried attempt),
	// each shot's thumbnail frame, vector and auto tags.
	const previousShotVectors = shots
		.map((s) => s.vectorId)
		.filter((id): id is string => !!id && !vectors.some((v) => v.id === id));
	const autoTags = shots.flatMap((shot) =>
		mergeLabels(shotLabels.get(shot.id) ?? []).map(({ label, z }) => ({
			shotId: shot.id,
			videoId: video.id,
			kind: "auto" as const,
			tag: label,
			tagKey: label.toLowerCase(),
			score: z,
			createdAt: now,
		})),
	);
	const insertRows = frameRows.map(({ labels: l, ...row }) => ({ ...row, tags: l.map((s) => s.label) }));
	await runBatch(db, [
		db
			.delete(videoFrames)
			.where(and(eq(videoFrames.videoId, video.id), eq(videoFrames.generation, generation))),
		...chunk(insertRows, 10).map((part) => db.insert(videoFrames).values(part)),
		...shots.map((shot) => {
			const span = { start: shot.startSeconds, end: shot.endSeconds };
			const middle = (span.start + span.end) / 2;
			const inShot = frameRows.filter((f) => f.shotId === shot.id);
			const best = inShot.sort((a, b) => Math.abs(a.seconds - middle) - Math.abs(b.seconds - middle))[0];
			return db
				.update(videoShots)
				.set({
					frameSeconds: best?.seconds ?? null,
					vectorId: shotVectorIds.get(shot.id) ?? null,
					generation,
					updatedAt: now,
				})
				.where(eq(videoShots.id, shot.id));
		}),
		db.delete(shotTags).where(and(eq(shotTags.videoId, video.id), eq(shotTags.kind, "auto"))),
		...chunk(autoTags, 14).map((part) => db.insert(shotTags).values(part).onConflictDoNothing()),
	]);

	// Superseded: earlier generations' frames, and shot vectors replaced above.
	const stale = await db
		.select({ vectorId: videoFrames.vectorId })
		.from(videoFrames)
		.where(and(eq(videoFrames.videoId, video.id), lt(videoFrames.generation, generation)))
		.all();
	const staleIds = [...stale.map((r) => r.vectorId), ...previousShotVectors];
	if (staleIds.length > 0) await deps.deleteByIds(staleIds);
	await db
		.delete(videoFrames)
		.where(and(eq(videoFrames.videoId, video.id), lt(videoFrames.generation, generation)))
		.run();
	await setRun(ctx, { framesStatus: "done", frameCount: frameRows.length });
}

// ---------------------------------------------------------------------------
// Step 3: transcript

async function deleteOldChunks(ctx: Context, below: number): Promise<void> {
	const { db, video } = ctx;
	const stale = await db
		.select({ vectorId: transcriptChunks.vectorId })
		.from(transcriptChunks)
		.where(and(eq(transcriptChunks.videoId, video.id), lt(transcriptChunks.generation, below)))
		.all();
	if (stale.length > 0) await ctx.deps.deleteByIds(stale.map((r) => r.vectorId));
	await db
		.delete(transcriptChunks)
		.where(and(eq(transcriptChunks.videoId, video.id), lt(transcriptChunks.generation, below)))
		.run();
}

async function transcriptStep(ctx: Context): Promise<void> {
	const { env, db, deps, video, run, now } = ctx;
	const transcript = await loadTranscript(env, video);
	if (transcript.status === "preparing") {
		await setRun(ctx, { transcriptStatus: "waiting" });
		return;
	}
	if (transcript.status !== "ready") {
		await deleteOldChunks(ctx, run.generation + 1);
		await setRun(ctx, { transcriptStatus: "unavailable", chunkCount: 0 });
		return;
	}
	// The text index (GET /search types=transcripts) too, while we have the cues.
	await indexTranscript(db, video.id, video.muxAssetId, transcript.cues);
	const chunks = chunkTranscript(transcript.cues);
	const values = chunks.length > 0 ? await deps.embedDocuments(chunks.map((c) => c.text)) : [];
	const rows = chunks.map((c, n) => ({
		videoId: video.id,
		generation: run.generation,
		idx: n,
		startSeconds: c.start,
		endSeconds: c.end,
		text: c.text,
		vectorId: speechVectorId(video.id, run.generation, n),
		createdAt: now,
	}));
	await deps.upsert(
		ctx.teamId,
		rows.map((row, n) => ({
			id: row.vectorId,
			values: values[n] ?? [],
			metadata: {
				kind: "speech",
				folderId: video.projectId,
				videoId: video.id,
				source: "mux_captions",
				t: row.startSeconds,
			},
		})),
	);
	await runBatch(db, [
		db
			.delete(transcriptChunks)
			.where(and(eq(transcriptChunks.videoId, video.id), eq(transcriptChunks.generation, run.generation))),
		...chunk(rows, 12).map((part) => db.insert(transcriptChunks).values(part)),
	]);
	await deleteOldChunks(ctx, run.generation);
	await setRun(ctx, { transcriptStatus: "done", chunkCount: rows.length });
}

// ---------------------------------------------------------------------------

async function loadReadyVideo(
	db: Db,
	videoId: string,
): Promise<{ video: ReadyVideo; teamId: string } | null> {
	const row = await db
		.select({ video: videos, teamId: projects.teamId })
		.from(videos)
		.innerJoin(projects, eq(projects.id, videos.projectId))
		.where(eq(videos.id, videoId))
		.get();
	if (!row) return null;
	const { video, teamId } = row;
	if (video.status !== "ready" || !video.muxAssetId || !video.muxPlaybackId) return null;
	return { video: video as ReadyVideo, teamId };
}

async function emitIndexed(ctx: Context): Promise<void> {
	try {
		await emitEventFromEnv(ctx.env, ctx.db, {
			type: "video.indexed",
			teamId: ctx.teamId,
			folderId: ctx.video.projectId,
			videoId: ctx.video.id,
			actor: null,
			data: { video: await hydrateVideo(ctx.db, ctx.video), index: toMediaIndex(ctx.video.id, ctx.run) },
		});
	} catch (error) {
		console.error("media index: video.indexed event failed", ctx.video.id, error);
	}
}

/**
 * Runs whatever steps of the video's index are due. Throws on failures worth
 * retrying (the queue retries with backoff); the lease is released either way.
 */
export async function runIndexJob(
	env: Env,
	db: Db,
	deps: MediaIndexDeps,
	job: IndexJob,
	now = Date.now(),
): Promise<JobOutcome> {
	const loaded = await loadReadyVideo(db, job.videoId);
	if (!loaded) return { kind: "skipped", reason: "not_ready" };
	const run = await claimRun(db, loaded.video, job, now);
	if (!run) return { kind: "busy" };
	const ctx: Context = {
		env,
		db,
		deps,
		video: loaded.video,
		teamId: loaded.teamId,
		run,
		now,
		exhausted: (job.waits ?? 0) >= MAX_WAITS,
	};
	try {
		await maybeReset(ctx, job);
		const before = { status: ctx.run.status, completedAt: ctx.run.completedAt };
		const due = [ctx.run.shotsStatus, ctx.run.framesStatus, ctx.run.transcriptStatus].some(
			(s) => !isTerminal(s),
		);
		if (due) await setRun(ctx, { status: "running", startedAt: ctx.run.startedAt ?? now });

		if (!isTerminal(ctx.run.shotsStatus)) await shotsStep(ctx);
		if (!isTerminal(ctx.run.framesStatus)) {
			if (isTerminal(ctx.run.shotsStatus)) await framesStep(ctx);
			else await setRun(ctx, { framesStatus: "waiting" });
		}
		if (!isTerminal(ctx.run.transcriptStatus)) await transcriptStep(ctx);

		const waiting = [ctx.run.shotsStatus, ctx.run.framesStatus, ctx.run.transcriptStatus].some(
			(s) => s === "waiting",
		);
		if (waiting && !ctx.exhausted) {
			await setRun(ctx, { error: null, leaseUntil: null });
			return { kind: "wait", delaySeconds: waitDelaySeconds(job.waits ?? 0) };
		}
		const status = waiting ? "partial" : "ready";
		const changed = before.status !== status || before.completedAt === null;
		await setRun(ctx, { status, error: null, completedAt: now, leaseUntil: null, nextWakeAt: null });
		if (changed) await emitIndexed(ctx);
		return { kind: "done", status };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		await setRun(ctx, { error: message.slice(0, 500), leaseUntil: null }).catch(() => {});
		throw error;
	}
}

/**
 * Reserves the video's one delayed re-check: true if this job should schedule
 * it (none is pending, or this job is that re-check), false if one already is.
 */
export async function reserveWake(
	db: Db,
	videoId: string,
	job: IndexJob,
	at: number,
	now = Date.now(),
): Promise<boolean> {
	const isWake = job.reason === "wake";
	const row = await db
		.update(mediaIndexRuns)
		.set({ nextWakeAt: at })
		.where(
			and(
				eq(mediaIndexRuns.videoId, videoId),
				isWake
					? sql`1 = 1`
					: or(isNull(mediaIndexRuns.nextWakeAt), lt(mediaIndexRuns.nextWakeAt, now + 5_000)),
			),
		)
		.returning({ videoId: mediaIndexRuns.videoId })
		.get();
	return !!row;
}

/** After the last retry: record the failure so the status says so. */
export async function markFailed(db: Db, videoId: string, error: unknown): Promise<void> {
	const message = error instanceof Error ? error.message : String(error);
	await db
		.update(mediaIndexRuns)
		.set({
			status: "failed",
			error: message.slice(0, 500),
			leaseUntil: null,
			nextWakeAt: null,
			updatedAt: Date.now(),
		})
		.where(eq(mediaIndexRuns.videoId, videoId))
		.run();
}
