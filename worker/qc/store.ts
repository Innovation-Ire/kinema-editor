// QC rows <-> API shapes, the team profile, the judge's context (previous
// version and sibling variants) and recording a finished run.
import { and, desc, eq, inArray, lt, ne, sql } from "drizzle-orm";
import type { QcBadge, QcReport, QcRun, UpdateQcProfileBody } from "#shared/operations/qc.ts";
import {
	DEFAULT_QC_PROFILE,
	judgeQc,
	QC_CHECK_IDS,
	QC_LOUDNESS_PRESETS,
	type QcCheckId,
	type QcContext,
	type QcMeasurements,
	type QcProfile,
} from "#shared/qc.ts";
import { hydrateVideo } from "../api/mappers.ts";
import { folderTeamId } from "../api/video-store.ts";
import type { Db, VideoRow } from "../db/client.ts";
import { qcProfiles, qcRuns } from "../db/schema/qc.ts";
import { videos } from "../db/schema.ts";
import { emitEventFromEnv } from "../events/emit.ts";
import { signalVideoChanged } from "../media/process.ts";
import { QC_STALE_AFTER_MS } from "./config.ts";

export type QcRunRow = typeof qcRuns.$inferSelect;

// ---------------------------------------------------------------------------
// Profiles

/** Stored sections over the defaults, so fields added later get their default. */
function withDefaults(stored: Partial<QcProfile> | null | undefined): QcProfile {
	const base = DEFAULT_QC_PROFILE;
	const s = stored ?? {};
	return {
		loudness: { ...base.loudness, ...s.loudness },
		colour: { ...base.colour, ...s.colour },
		black: { ...base.black, ...s.black },
		freeze: { ...base.freeze, ...s.freeze },
		flash: { ...base.flash, ...s.flash },
		format: { ...base.format, ...s.format },
		duration: { ...base.duration, ...s.duration },
		raw: { ...base.raw, ...s.raw },
	};
}

export type StoredProfile = { profile: QcProfile; isDefault: boolean; updatedAt: number | null };

export async function loadProfile(db: Db, teamId: string | null): Promise<StoredProfile> {
	if (!teamId) return { profile: withDefaults(null), isDefault: true, updatedAt: null };
	const row = await db.select().from(qcProfiles).where(eq(qcProfiles.teamId, teamId)).get();
	if (!row) return { profile: withDefaults(null), isDefault: true, updatedAt: null };
	return { profile: withDefaults(row.profile), isDefault: false, updatedAt: row.updatedAt };
}

/** Applies a PATCH body: sections merge; a loudness preset fills in its numbers. */
export function mergeProfile(current: QcProfile, patch: UpdateQcProfileBody): QcProfile {
	const base = patch.reset ? withDefaults(null) : current;
	let loudness = base.loudness;
	if (patch.loudness) {
		const { preset, ...numbers } = patch.loudness;
		const fromPreset = preset && preset !== "custom" ? { preset, ...QC_LOUDNESS_PRESETS[preset] } : {};
		const edited = Object.keys(numbers).length > 0;
		loudness = {
			...base.loudness,
			...fromPreset,
			...numbers,
			preset: preset ?? (edited ? "custom" : base.loudness.preset),
		};
	}
	return {
		loudness,
		colour: { ...base.colour, ...patch.colour },
		black: { ...base.black, ...patch.black },
		freeze: { ...base.freeze, ...patch.freeze },
		flash: { ...base.flash, ...patch.flash },
		format: { ...base.format, ...patch.format },
		duration: { ...base.duration, ...patch.duration },
		raw: { ...base.raw, ...patch.raw },
	};
}

/**
 * Compare-and-set on the stored row's updatedAt (null: no row yet), so two
 * admins editing at once can't silently overwrite each other. false on a race.
 */
export async function saveProfile(
	db: Db,
	input: {
		teamId: string;
		profile: QcProfile;
		userId: string;
		now: number;
		expectedUpdatedAt: number | null;
	},
): Promise<boolean> {
	const { teamId, profile, userId, now, expectedUpdatedAt } = input;
	if (expectedUpdatedAt === null) {
		const inserted = await db
			.insert(qcProfiles)
			.values({ teamId, profile, updatedAt: now, updatedByUserId: userId })
			.onConflictDoNothing({ target: qcProfiles.teamId })
			.returning({ teamId: qcProfiles.teamId })
			.get();
		return !!inserted;
	}
	const updated = await db
		.update(qcProfiles)
		.set({ profile, updatedAt: now, updatedByUserId: userId })
		.where(and(eq(qcProfiles.teamId, teamId), eq(qcProfiles.updatedAt, expectedUpdatedAt)))
		.returning({ teamId: qcProfiles.teamId })
		.get();
	return !!updated;
}

// ---------------------------------------------------------------------------
// Rows -> API

export function toQcRun(row: QcRunRow): QcRun {
	return {
		id: row.id,
		videoId: row.videoId,
		role: row.role,
		trigger: row.trigger,
		status: row.status,
		summary: row.summary ?? null,
		error: row.error ?? null,
		createdAt: row.createdAt,
		startedAt: row.startedAt ?? null,
		completedAt: row.completedAt ?? null,
	};
}

export function toQcReport(row: QcRunRow): QcReport | null {
	if (row.status !== "completed" || !row.summary || !row.checks || row.completedAt === null) return null;
	return {
		runId: row.id,
		videoId: row.videoId,
		role: row.role,
		trigger: row.trigger,
		summary: row.summary,
		counts: { pass: row.countPass ?? 0, warn: row.countWarn ?? 0, fail: row.countFail ?? 0 },
		profileKind: row.profileKind ?? "cut",
		loudnessPreset: (row.loudnessPreset as QcReport["loudnessPreset"] | null) ?? "custom",
		durationSeconds: row.durationSeconds ?? null,
		checks: row.checks,
		ffmpegVersion: row.ffmpegVersion ?? null,
		createdAt: row.createdAt,
		completedAt: row.completedAt,
	};
}

const checkIds = (ids: string[] | null | undefined): QcCheckId[] =>
	(ids ?? []).filter((id): id is QcCheckId => (QC_CHECK_IDS as readonly string[]).includes(id));

export function toQcBadge(row: QcRunRow): QcBadge | null {
	if (!row.summary || row.completedAt === null) return null;
	return {
		runId: row.id,
		role: row.role,
		summary: row.summary,
		counts: { pass: row.countPass ?? 0, warn: row.countWarn ?? 0, fail: row.countFail ?? 0 },
		failing: checkIds(row.failing),
		warning: checkIds(row.warning),
		completedAt: row.completedAt,
	};
}

/**
 * Badges for many videos at once (the newest completed run of each). For a
 * `qc` expansion on GET /videos; not wired there yet (that route belongs to
 * the core videos area).
 */
export async function qcBadgesFor(db: Db, videoIds: readonly string[]): Promise<Map<string, QcBadge>> {
	const out = new Map<string, QcBadge>();
	for (let i = 0; i < videoIds.length; i += 90) {
		const part = videoIds.slice(i, i + 90);
		const rows = await db
			.select()
			.from(qcRuns)
			.where(and(inArray(qcRuns.videoId, part), eq(qcRuns.latest, true)))
			.all();
		for (const row of rows) {
			const badge = toQcBadge(row);
			if (badge) out.set(row.videoId, badge);
		}
	}
	return out;
}

function expireStaleRunsQuery(db: Db, videoId: string, now: number) {
	return db
		.update(qcRuns)
		.set({ status: "failed", token: null, error: "No result arrived in time.", completedAt: now })
		.where(
			and(
				eq(qcRuns.videoId, videoId),
				inArray(qcRuns.status, ["queued", "running"]),
				lt(qcRuns.createdAt, now - QC_STALE_AFTER_MS),
			),
		);
}

/** Runs queued or running for too long (a container that died without calling back) are failed. */
export async function expireStaleRuns(db: Db, videoId: string, now = Date.now()): Promise<void> {
	await expireStaleRunsQuery(db, videoId, now).run();
}

/**
 * GET /videos/:id/qc in one D1 round trip: the video row, expiring its stale
 * runs, then its latest run and latest completed run (a batch runs in order,
 * so the reads see the expiry). video null when there is no such video.
 */
export async function loadQcState(
	db: Db,
	videoId: string,
	now = Date.now(),
): Promise<{ video: VideoRow | null; run: QcRunRow | null; report: QcRunRow | null }> {
	const [found, , run, report] = await db.batch([
		db.select().from(videos).where(eq(videos.id, videoId)).limit(1),
		expireStaleRunsQuery(db, videoId, now),
		db
			.select()
			.from(qcRuns)
			.where(eq(qcRuns.videoId, videoId))
			.orderBy(desc(qcRuns.createdAt), desc(qcRuns.id))
			.limit(1),
		db
			.select()
			.from(qcRuns)
			.where(and(eq(qcRuns.videoId, videoId), eq(qcRuns.status, "completed")))
			.orderBy(desc(qcRuns.createdAt), desc(qcRuns.id))
			.limit(1),
	]);
	return { video: found[0] ?? null, run: run[0] ?? null, report: report[0] ?? null };
}

// ---------------------------------------------------------------------------
// The judge's context

/** A video's length for comparisons: its newest QC measurement, else what Mux reported. */
async function durationOf(db: Db, video: Pick<VideoRow, "id" | "durationSeconds">): Promise<number | null> {
	const row = await db
		.select({ durationSeconds: qcRuns.durationSeconds })
		.from(qcRuns)
		.where(and(eq(qcRuns.videoId, video.id), eq(qcRuns.latest, true)))
		.get();
	return row?.durationSeconds ?? video.durationSeconds ?? null;
}

export async function judgeContext(db: Db, video: VideoRow): Promise<QcContext> {
	const stack = await db
		.select()
		.from(videos)
		.where(and(eq(videos.versionStackId, video.versionStackId), ne(videos.id, video.id)))
		.all();
	const earlier = stack.filter((v) => v.versionNumber < video.versionNumber);
	let previousVersion: QcContext["previousVersion"] = null;
	if (video.kind === "cut" && earlier.length > 0) {
		const number = Math.max(...earlier.map((v) => v.versionNumber));
		const candidates = earlier.filter((v) => v.versionNumber === number);
		// The picked variant, else the unlabelled one, else the first.
		const pick =
			candidates.find((v) => v.picked) ?? candidates.find((v) => v.variant === null) ?? candidates[0];
		const duration = pick ? await durationOf(db, pick) : null;
		if (pick && duration !== null) {
			previousVersion = { videoId: pick.id, versionNumber: number, durationSeconds: duration };
		}
	}
	const variants: QcContext["variants"] = [];
	for (const sibling of stack.filter((v) => v.versionNumber === video.versionNumber)) {
		const duration = await durationOf(db, sibling);
		if (duration !== null)
			variants.push({ videoId: sibling.id, variant: sibling.variant, durationSeconds: duration });
	}
	return { kind: video.kind, previousVersion, variants };
}

// ---------------------------------------------------------------------------
// Finishing a run

export type QcOutcome = { ok: true; measurements: QcMeasurements } | { ok: false; error: string };

/** Marks `runId` the newest completed run of its video, unless a newer one already completed. */
async function markLatest(db: Db, row: QcRunRow): Promise<void> {
	await db.run(sql`
		update qc_runs set latest = (id = ${row.id})
		where video_id = ${row.videoId} and status = 'completed'
		and not exists (
			select 1 from qc_runs n where n.video_id = ${row.videoId} and n.status = 'completed'
			and (n.created_at > ${row.createdAt} or (n.created_at = ${row.createdAt} and n.id > ${row.id}))
		)`);
}

/**
 * Records a runner's result for a running run: judges it against the team's
 * profile, stores the report, and emits video.qc.completed. Compare-and-set
 * on the run's token, so a duplicate or late callback changes nothing.
 * Returns the updated row, or null when the run was no longer waiting.
 */
export async function completeRun(
	env: Env,
	db: Db,
	run: QcRunRow,
	outcome: QcOutcome,
	now = Date.now(),
): Promise<QcRunRow | null> {
	const waiting = and(eq(qcRuns.id, run.id), eq(qcRuns.status, "running"), eq(qcRuns.token, run.token ?? ""));
	const video = await db.select().from(videos).where(eq(videos.id, run.videoId)).get();
	if (!outcome.ok || !video) {
		const error = outcome.ok ? "The video was deleted." : outcome.error.slice(0, 500);
		const failed = await db
			.update(qcRuns)
			.set({ status: "failed", token: null, error, completedAt: now })
			.where(waiting)
			.returning()
			.get();
		if (failed && video) await announce(env, db, video, failed);
		return failed ?? null;
	}
	const teamId = await folderTeamId(db, video.projectId);
	const { profile } = await loadProfile(db, teamId);
	const judged = judgeQc(outcome.measurements, profile, await judgeContext(db, video));
	const done = await db
		.update(qcRuns)
		.set({
			status: "completed",
			token: null,
			summary: judged.summary,
			countPass: judged.counts.pass,
			countWarn: judged.counts.warn,
			countFail: judged.counts.fail,
			failing: judged.checks.filter((c) => c.status === "fail").map((c) => c.id),
			warning: judged.checks.filter((c) => c.status === "warn").map((c) => c.id),
			profileKind: video.kind,
			loudnessPreset: profile.loudness.preset,
			durationSeconds: outcome.measurements.probe.durationSeconds,
			checks: judged.checks,
			measurements: outcome.measurements,
			profile,
			ffmpegVersion: outcome.measurements.ffmpegVersion,
			error: null,
			completedAt: now,
		})
		.where(waiting)
		.returning()
		.get();
	if (!done) return null;
	await markLatest(db, done);
	await announce(env, db, video, done);
	return done;
}

/** Marks a run failed outside a callback (it couldn't start) and tells listeners. */
export async function failRun(
	env: Env,
	db: Db,
	runId: string,
	error: string,
	now = Date.now(),
): Promise<void> {
	const failed = await db
		.update(qcRuns)
		.set({ status: "failed", token: null, error: error.slice(0, 500), completedAt: now })
		.where(and(eq(qcRuns.id, runId), inArray(qcRuns.status, ["queued", "running"])))
		.returning()
		.get();
	if (!failed) return;
	const video = await db.select().from(videos).where(eq(videos.id, failed.videoId)).get();
	if (video) await announce(env, db, video, failed);
}

/** video.qc.completed (also for a run that failed, so waiters stop waiting) and a realtime nudge. Never throws. */
async function announce(env: Env, db: Db, video: VideoRow, row: QcRunRow): Promise<void> {
	try {
		const teamId = await folderTeamId(db, video.projectId);
		if (teamId) {
			await emitEventFromEnv(env, db, {
				type: "video.qc.completed",
				teamId,
				folderId: video.projectId,
				videoId: video.id,
				actor: null,
				data: {
					video: await hydrateVideo(db, video),
					qc: {
						run: toQcRun(row),
						badge: toQcBadge(row),
					},
				},
			});
		}
		await signalVideoChanged(env, db, video);
	} catch (error) {
		console.error("qc: announcing a finished run failed", row.id, error);
	}
}
