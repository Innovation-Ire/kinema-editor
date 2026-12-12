// Automatic quality checks (QC): one row per run (queued -> running ->
// completed | failed | superseded) holding the report, and one profile
// (thresholds) per team. Migration: migrations/0007_qc.sql.
import { index, integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { QcCheckResult, QcMeasurements, QcProfile } from "#shared/qc.ts";

export const qcRuns = sqliteTable(
	"qc_runs",
	{
		id: text("id").primaryKey(),
		videoId: text("video_id").notNull(),
		/** The file checked: source when it was uploaded, else proxy. */
		role: text("role", { enum: ["source", "proxy"] }).notNull(),
		/** The R2 key at the time the run was queued; a changed key means the file was replaced. */
		fileKey: text("file_key").notNull(),
		trigger: text("trigger", { enum: ["upload", "import", "manual"] }).notNull(),
		status: text("status", { enum: ["queued", "running", "completed", "failed", "superseded"] }).notNull(),
		/** HMAC key for the runner's callback; set when the run starts, cleared when it ends. */
		token: text("token"),
		/** Queue deliveries so far (container start retries). */
		attempts: integer("attempts").notNull().default(0),
		summary: text("summary", { enum: ["pass", "warn", "fail"] }),
		countPass: integer("count_pass"),
		countWarn: integer("count_warn"),
		countFail: integer("count_fail"),
		/** Check ids that failed / warned, for the team-wide list's `check` filter. */
		failing: text("failing", { mode: "json" }).$type<string[]>(),
		warning: text("warning", { mode: "json" }).$type<string[]>(),
		/** 1 on the newest completed run of its video; GET /qc lists these. */
		latest: integer("latest", { mode: "boolean" }).notNull().default(false),
		profileKind: text("profile_kind", { enum: ["cut", "raw"] }),
		loudnessPreset: text("loudness_preset"),
		durationSeconds: real("duration_seconds"),
		checks: text("checks", { mode: "json" }).$type<QcCheckResult[]>(),
		/** The runner's raw measurements, so a report can be re-judged without re-reading the file. */
		measurements: text("measurements", { mode: "json" }).$type<QcMeasurements>(),
		/** The profile the report was judged against. */
		profile: text("profile", { mode: "json" }).$type<QcProfile>(),
		ffmpegVersion: text("ffmpeg_version"),
		error: text("error"),
		requestedByUserId: text("requested_by_user_id"),
		requestedByKeyId: text("requested_by_key_id"),
		createdAt: integer("created_at").notNull(),
		startedAt: integer("started_at"),
		completedAt: integer("completed_at"),
	},
	(t) => [
		index("qc_runs_video_idx").on(t.videoId, t.createdAt),
		index("qc_runs_latest_idx").on(t.latest, t.summary, t.completedAt),
		index("qc_runs_status_idx").on(t.status, t.createdAt),
	],
);

/** The team's QC thresholds. No row: shared/qc.ts DEFAULT_QC_PROFILE. */
export const qcProfiles = sqliteTable("qc_profiles", {
	teamId: text("team_id").primaryKey(),
	profile: text("profile", { mode: "json" }).$type<QcProfile>().notNull(),
	updatedAt: integer("updated_at").notNull(),
	updatedByUserId: text("updated_by_user_id"),
});
