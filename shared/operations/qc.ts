// Registry entries for automatic quality checks (QC): a video's latest report,
// re-running it, the team-wide list of results and the team's QC profile
// (thresholds). Check definitions, measuring and judging: shared/qc.ts.
// Routes: apps/worker/api/qc.ts. The run itself: apps/worker/qc/ and apps/qc-runner/.

import { z } from "zod";
import { FILE_ROLES, listOf, VIDEO_KINDS, videoSummarySchema } from "../contract.ts";
import { lazySchema } from "../lazy.ts";
import type { Operation } from "../operations.ts";
import {
	DEFAULT_QC_PROFILE,
	QC_CHECK_IDS,
	QC_CHECK_LABELS,
	QC_CHECK_STATUSES,
	QC_LOUDNESS_PRESET_NAMES,
	QC_LOUDNESS_PRESETS,
	QC_RAW_MODES,
	QC_SUMMARIES,
	type QcCheckResult,
	type QcProfile,
} from "../qc.ts";
import { enumListParam, pageQuery } from "../query.ts";
import { EX_FOLDER, EX_VIDEO, exError, T0 } from "./examples.ts";

// ---------------------------------------------------------------------------
// Enums

/** What started a run. */
export const QC_TRIGGERS = ["upload", "import", "manual"] as const;
export type QcTrigger = (typeof QC_TRIGGERS)[number];

/** A run's lifecycle: queued -> running -> completed | failed; superseded when a newer run replaces it. */
export const QC_RUN_STATUSES = ["queued", "running", "completed", "failed", "superseded"] as const;
export type QcRunStatus = (typeof QC_RUN_STATUSES)[number];

// ---------------------------------------------------------------------------
// Schemas

const verdict = lazySchema(() => z.enum(["warn", "fail"]));
const lufs = lazySchema(() => z.number().min(-70).max(0));
const lu = lazySchema(() => z.number().min(0).max(20));
const fraction = lazySchema(() => z.number().min(0).max(1));
const secondsSetting = lazySchema(() => z.number().min(0).max(3600));
const rawMode = lazySchema(() => z.enum(QC_RAW_MODES));

export const qcProfileSchema = lazySchema(
	() =>
		z
			.object({
				loudness: z.object({
					preset: z
						.enum(QC_LOUDNESS_PRESET_NAMES)
						.describe("web (-14 LUFS), broadcast (EBU R128, -23 LUFS) or custom."),
					integratedLufs: lufs.describe("Target integrated loudness, LUFS."),
					toleranceLu: lu.describe("Within ±this of the target: pass."),
					failToleranceLu: lu.describe("Within ±this: warn; beyond it: fail."),
					truePeakMaxDbtp: z.number().min(-20).max(3).describe("Highest allowed true peak, dBTP."),
					truePeakOver: verdict.describe("What a true peak above the maximum is."),
				}),
				colour: z.object({
					primaries: z.string().min(1).max(40).describe("Expected ffprobe color_primaries, e.g. bt709."),
					transfer: z.string().min(1).max(40).describe("Expected color_transfer, e.g. bt709."),
					matrix: z.string().min(1).max(40).describe("Expected color_space (matrix), e.g. bt709."),
					range: z.string().min(1).max(40).describe("Expected color_range: tv (limited) or pc (full)."),
					untagged: verdict.describe("What a missing tag is."),
					mismatch: verdict.describe("What a different tag is (e.g. bt2020 or PQ)."),
				}),
				black: z.object({
					pixelThreshold: fraction.describe("blackdetect pix_th: luma below this is black."),
					pictureThreshold: fraction.describe(
						"blackdetect pic_th: share of black pixels that makes a black frame.",
					),
					ignoreEdgesSeconds: secondsSetting.describe(
						"Black touching the first or last this-many seconds is reported only.",
					),
					failSeconds: secondsSetting.describe("Any black in the programme warns; a run this long fails."),
				}),
				freeze: z.object({
					noiseDb: z.number().min(-90).max(0).describe("freezedetect noise tolerance, dB."),
					minSeconds: z.number().min(0.1).max(3600).describe("Shortest hold reported."),
					ignoreEdgesSeconds: secondsSetting,
					failSeconds: secondsSetting.describe("A hold this long fails; shorter ones warn."),
				}),
				flash: z.object({
					enabled: z.boolean(),
					lumaJump: fraction.describe(
						"A single frame whose average luma differs from both neighbours by this share of the 8-bit range. A heuristic, not a photosensitivity test.",
					),
				}),
				format: z.object({
					resolutions: z
						.array(z.string().regex(/^\d+x\d+$/, "Use WIDTHxHEIGHT."))
						.max(50)
						.nullable()
						.describe("Allowed sizes, e.g. 3840x2160; null accepts any."),
					frameRates: z
						.array(z.number().positive().max(1000))
						.max(50)
						.nullable()
						.describe("null accepts any."),
					audioChannels: z.array(z.number().int().min(1).max(64)).max(20).nullable(),
					audioLayouts: z
						.array(z.string().min(1).max(40))
						.max(20)
						.nullable()
						.describe("ffprobe layouts: stereo, 5.1, …"),
					requireAudio: z.boolean().describe("Cuts without audio warn (raw clips never do)."),
					warnInterlaced: z.boolean(),
				}),
				duration: z.object({
					versionDeltaWarnSeconds: secondsSetting
						.nullable()
						.describe(
							"Warn when a version's length differs from the previous version's by more; null reports only.",
						),
					variantToleranceFrames: z
						.number()
						.int()
						.min(0)
						.max(1000)
						.describe("How close variants of one version must be."),
					variantMismatch: verdict,
				}),
				raw: z
					.object({
						loudness: rawMode,
						colour: rawMode,
						black: rawMode,
						freeze: rawMode,
						flash: rawMode,
						format: rawMode,
						duration: rawMode,
					})
					.describe(
						"Raw clips, per check: judge like cuts, warn_only (never fail) or report (never judged).",
					),
			})
			.meta({ id: "QcProfile" }) satisfies z.ZodType<QcProfile>,
);

const qcValue = lazySchema(() => z.union([z.number(), z.string(), z.boolean(), z.null()]));

export const qcEventSchema = lazySchema(() =>
	z
		.object({
			startSeconds: z.number().describe("Seek here."),
			endSeconds: z.number().nullable(),
			durationSeconds: z.number().nullable(),
			status: z.enum(["warn", "fail", "info"]),
			note: z.string(),
		})
		.meta({ id: "QcEvent" }),
);

export const qcCheckSchema = lazySchema(
	() =>
		z
			.object({
				id: z.enum(QC_CHECK_IDS),
				label: z.string(),
				status: z
					.enum(QC_CHECK_STATUSES)
					.describe(
						"pass, warn or fail; info when measured but not judged (raw clips); skipped when not measured.",
					),
				summary: z.string(),
				heuristic: z
					.boolean()
					.describe("true for the flash-frame check: a luma heuristic, not a photosensitivity test."),
				measured: z.record(z.string(), qcValue),
				expected: z.record(z.string(), z.union([qcValue, z.array(qcValue)])),
				events: z.array(qcEventSchema).describe("Moments to seek to, at most 100."),
				eventCount: z.number().int(),
			})
			.meta({ id: "QcCheck" }) satisfies z.ZodType<QcCheckResult>,
);

const counts = lazySchema(() =>
	z.object({ pass: z.number().int(), warn: z.number().int(), fail: z.number().int() }),
);

export const qcReportSchema = lazySchema(() =>
	z
		.object({
			runId: z.string(),
			videoId: z.string(),
			role: z
				.enum(FILE_ROLES)
				.describe("The file checked: the original (source) when there is one, else the review copy."),
			trigger: z.enum(QC_TRIGGERS),
			summary: z.enum(QC_SUMMARIES).describe("The badge: the worst verdict."),
			counts,
			profileKind: z.enum(VIDEO_KINDS).describe("raw: the lighter raw-clip profile was applied."),
			loudnessPreset: z.enum(QC_LOUDNESS_PRESET_NAMES),
			durationSeconds: z.number().nullable(),
			checks: z.array(qcCheckSchema),
			ffmpegVersion: z.string().nullable(),
			createdAt: z.number().int(),
			completedAt: z.number().int(),
		})
		.meta({ id: "QcReport" }),
);
export type QcReport = z.infer<typeof qcReportSchema>;

export const qcRunSchema = lazySchema(() =>
	z
		.object({
			id: z.string(),
			videoId: z.string(),
			role: z.enum(FILE_ROLES),
			trigger: z.enum(QC_TRIGGERS),
			status: z.enum(QC_RUN_STATUSES),
			summary: z.enum(QC_SUMMARIES).nullable(),
			error: z.string().nullable(),
			createdAt: z.number().int(),
			startedAt: z.number().int().nullable(),
			completedAt: z.number().int().nullable(),
		})
		.meta({ id: "QcRun" }),
);
export type QcRun = z.infer<typeof qcRunSchema>;

/** A video's badge, for lists. */
export const qcBadgeSchema = lazySchema(() =>
	z
		.object({
			runId: z.string(),
			role: z.enum(FILE_ROLES),
			summary: z.enum(QC_SUMMARIES),
			counts,
			failing: z.array(z.enum(QC_CHECK_IDS)),
			warning: z.array(z.enum(QC_CHECK_IDS)),
			completedAt: z.number().int(),
		})
		.meta({ id: "QcBadge" }),
);
export type QcBadge = z.infer<typeof qcBadgeSchema>;

export const qcProfileResponseSchema = lazySchema(() =>
	z.object({
		profile: qcProfileSchema,
		isDefault: z.boolean().describe("true until an admin changes it."),
		updatedAt: z.number().int().nullable(),
		etag: z.string(),
	}),
);

export const updateQcProfileBody = lazySchema(() =>
	z
		.object({
			reset: z.boolean().optional().describe("true: start from the defaults, then apply the rest."),
			loudness: qcProfileSchema.shape.loudness
				.partial()
				.optional()
				.describe(
					"Setting preset to web or broadcast fills in its numbers; changing a number without a preset makes it custom.",
				),
			colour: qcProfileSchema.shape.colour.partial().optional(),
			black: qcProfileSchema.shape.black.partial().optional(),
			freeze: qcProfileSchema.shape.freeze.partial().optional(),
			flash: qcProfileSchema.shape.flash.partial().optional(),
			format: qcProfileSchema.shape.format.partial().optional(),
			duration: qcProfileSchema.shape.duration.partial().optional(),
			raw: qcProfileSchema.shape.raw.partial().optional(),
		})
		.strict(),
);
export type UpdateQcProfileBody = z.infer<typeof updateQcProfileBody>;

export const runQcBody = lazySchema(() =>
	z.object({
		role: z
			.enum(FILE_ROLES)
			.optional()
			.describe(
				"Which file to check. Default: the original (source) when it's uploaded, else the review copy.",
			),
	}),
);

const videoParams = lazySchema(() => z.object({ videoId: z.string().min(1).describe("The video's id.") }));

export const listQcQuery = lazySchema(() =>
	z.object({
		status: enumListParam(QC_SUMMARIES, "Badges"),
		check: enumListParam(QC_CHECK_IDS, "Only reports where one of these checks warns or fails"),
		folder: z.string().min(1).optional().describe("Only videos directly in this folder."),
		ancestor: z.string().min(1).optional().describe("Only videos in this folder or anywhere below it."),
		kind: enumListParam(VIDEO_KINDS, "Kinds"),
		...pageQuery,
	}),
);

// ---------------------------------------------------------------------------
// Examples

const EX_RUN_ID = "qc_7c1e9a";

const EX_CHECKS: QcCheckResult[] = [
	{
		id: "loudness",
		label: QC_CHECK_LABELS.loudness,
		status: "fail",
		summary: "-9.6 LUFS integrated (target -14.0, +4.4 LU), true peak 0.3 dBTP (over -1.0).",
		heuristic: false,
		measured: {
			integratedLufs: -9.6,
			truePeakDbtp: 0.3,
			loudnessRangeLu: 5.1,
			audioStreamIndex: 1,
			audioStreams: 1,
		},
		expected: { integratedLufs: -14, toleranceLu: 1, truePeakMaxDbtp: -1, preset: "web" },
		events: [],
		eventCount: 0,
	},
	{
		id: "colour",
		label: QC_CHECK_LABELS.colour,
		status: "pass",
		summary: "Tagged bt709/bt709/bt709, tv range.",
		heuristic: false,
		measured: { primaries: "bt709", transfer: "bt709", matrix: "bt709", range: "tv", untagged: false },
		expected: { primaries: "bt709", transfer: "bt709", matrix: "bt709", range: "tv" },
		events: [],
		eventCount: 0,
	},
	{
		id: "black",
		label: QC_CHECK_LABELS.black,
		status: "warn",
		summary: "1 black run in the programme, longest 0.04 s.",
		heuristic: false,
		measured: { runs: 2, programmeRuns: 1, longestSeconds: 0.042 },
		expected: { ignoreEdgesSeconds: 1, failSeconds: 2 },
		events: [
			{
				startSeconds: 0,
				endSeconds: 0.5,
				durationSeconds: 0.5,
				status: "info",
				note: "Black at the head or tail.",
			},
			{
				startSeconds: 41.208,
				endSeconds: 41.25,
				durationSeconds: 0.042,
				status: "warn",
				note: "Single black frame.",
			},
		],
		eventCount: 2,
	},
];

const EX_REPORT: QcReport = {
	runId: EX_RUN_ID,
	videoId: EX_VIDEO.id,
	role: "source",
	trigger: "upload",
	summary: "fail",
	counts: { pass: 1, warn: 1, fail: 1 },
	profileKind: "cut",
	loudnessPreset: "web",
	durationSeconds: 92.4,
	checks: EX_CHECKS,
	ffmpegVersion: "ffmpeg version 9.1 Copyright (c) 2000-2026 the FFmpeg developers",
	createdAt: T0 - 900_000,
	completedAt: T0 - 600_000,
};

const EX_RUN: QcRun = {
	id: EX_RUN_ID,
	videoId: EX_VIDEO.id,
	role: "source",
	trigger: "upload",
	status: "completed",
	summary: "fail",
	error: null,
	createdAt: T0 - 900_000,
	startedAt: T0 - 890_000,
	completedAt: T0 - 600_000,
};

const EX_BADGE: QcBadge = {
	runId: EX_RUN_ID,
	role: "source",
	summary: "fail",
	counts: { pass: 1, warn: 1, fail: 1 },
	failing: ["loudness"],
	warning: ["black"],
	completedAt: T0 - 600_000,
};

const EX_SUMMARY = {
	id: EX_VIDEO.id,
	folderId: EX_VIDEO.folderId,
	kind: EX_VIDEO.kind,
	title: EX_VIDEO.title,
	status: EX_VIDEO.status,
	workflowStatus: EX_VIDEO.workflowStatus,
	stackId: EX_VIDEO.stackId,
	versionNumber: EX_VIDEO.versionNumber,
	variant: EX_VIDEO.variant,
	durationSeconds: EX_VIDEO.durationSeconds,
	unresolvedCommentCount: EX_VIDEO.unresolvedCommentCount,
	updatedAt: EX_VIDEO.updatedAt,
};

// ---------------------------------------------------------------------------

export const QC_OPERATIONS = [
	{
		id: "qc.get",
		method: "GET",
		path: "/videos/:videoId/qc",
		scope: "videos:read",
		access: "path",
		summary: "Get a video's latest quality-check report",
		description:
			"When a runner is configured, automatic QC runs on every uploaded or imported file (the original when there is one, else the review copy; role says which) and takes minutes, not seconds. report is the latest completed result: a badge (summary pass, warn or fail), then one entry per check (loudness and true peak, colour tags, black frames, frozen frames, flash frames, format, duration) with what was measured, what the team's QC profile expects, and events with startSeconds you can seek to or comment on. run is the latest run in any state (queued, running, failed, superseded); report is null until one completes. The flash-frame check is a luma heuristic, not a photosensitivity test. Raw clips use a lighter profile (loudness and colour are reported, not judged). Wait for video.qc.completed rather than polling.",
		params: videoParams,
		status: 200,
		response: lazySchema(() => z.object({ report: qcReportSchema.nullable(), run: qcRunSchema.nullable() })),
		events: [],
		examples: [
			{
				params: { videoId: EX_VIDEO.id },
				response: { status: 200, body: { report: EX_REPORT, run: EX_RUN } },
			},
			{
				title: "Still running",
				params: { videoId: "v_new" },
				response: {
					status: 200,
					body: {
						report: null,
						run: { ...EX_RUN, videoId: "v_new", status: "running", summary: null, completedAt: null },
					},
				},
			},
		],
	},
	{
		id: "qc.run",
		method: "POST",
		path: "/videos/:videoId/qc",
		scope: "qc:run",
		access: "path",
		minRole: "member",
		summary: "Run the quality checks on a video again",
		description:
			"Queues a new QC run, for example after changing the team's QC profile. It replaces any run still queued or running for this video (that one becomes superseded). Answers 202 with the run; the report arrives with the video.qc.completed event (or poll GET /videos/:videoId/qc). Checks run on the original when it's uploaded, else the review copy; role picks one. Costs container time (about $0.40 per hour of running), so don't loop on it. 409 not_ready when the file isn't uploaded. 503 qc_not_configured when the server has no runner.",
		params: videoParams,
		body: runQcBody,
		status: 202,
		response: lazySchema(() => z.object({ run: qcRunSchema })),
		events: [],
		errors: ["not_ready", "qc_not_configured"],
		examples: [
			{
				params: { videoId: EX_VIDEO.id },
				body: {},
				response: {
					status: 202,
					body: {
						run: {
							...EX_RUN,
							id: "qc_9d02b4",
							trigger: "manual",
							status: "queued",
							summary: null,
							createdAt: T0,
							startedAt: null,
							completedAt: null,
						},
					},
				},
			},
			{
				title: "No file yet",
				params: { videoId: "v_new" },
				body: { role: "source" },
				response: { status: 409, body: exError("not_ready", "The source file isn't uploaded yet.") },
			},
		],
	},
	{
		id: "qc.list",
		method: "GET",
		path: "/qc",
		scope: "videos:read",
		access: "filtered",
		summary: "List QC results across the team, e.g. everything that fails",
		description:
			"One row per video that has a completed QC report: the video and its badge (summary, counts, and which checks fail or warn), newest result first. Filter by status (pass, warn, fail), check (reports where those checks warn or fail, e.g. check=loudness), folder or ancestor (a whole subtree), and kind. Videos without a report are left out; videos outside your key's folders or kinds never appear. Then GET /videos/:videoId/qc for a report's details.",
		query: listQcQuery,
		status: 200,
		response: lazySchema(() => listOf(z.object({ video: videoSummarySchema, qc: qcBadgeSchema }))),
		events: [],
		examples: [
			{
				query: { status: "fail", ancestor: EX_FOLDER.id },
				response: { status: 200, body: { data: [{ video: EX_SUMMARY, qc: EX_BADGE }], nextCursor: null } },
			},
		],
	},
	{
		id: "qc.profile_get",
		method: "GET",
		path: "/qc/profile",
		scope: "videos:read",
		access: "filtered",
		summary: "Get the team's QC profile (the thresholds)",
		description: `The thresholds every QC run is judged against: loudness target (web: ${QC_LOUDNESS_PRESETS.web.integratedLufs} LUFS, true peak ${QC_LOUDNESS_PRESETS.web.truePeakMaxDbtp} dBTP; broadcast: ${QC_LOUDNESS_PRESETS.broadcast.integratedLufs} LUFS), expected colour tags (Rec.709 SDR), black and freeze limits, the flash heuristic, allowed formats, duration rules, and how raw clips are treated. isDefault is true until an admin changes it with PATCH /qc/profile.`,
		status: 200,
		response: qcProfileResponseSchema,
		events: [],
		examples: [
			{
				response: {
					status: 200,
					body: { profile: DEFAULT_QC_PROFILE, isDefault: true, updatedAt: null, etag: "0" },
				},
			},
		],
	},
	{
		id: "qc.profile_update",
		method: "PATCH",
		path: "/qc/profile",
		scope: "qc:manage",
		access: "refused",
		minRole: "admin",
		summary: "Change the team's QC thresholds",
		description:
			"Admins only. Send only the sections and fields to change; each section merges into the current profile (reset: true starts from the defaults). loudness.preset web or broadcast fills in that preset's numbers. New thresholds apply to runs that finish from now on; POST /videos/:videoId/qc re-judges a video. Send If-Match with the etag to avoid overwriting someone else's change.",
		body: updateQcProfileBody,
		status: 200,
		response: qcProfileResponseSchema,
		events: [],
		ifMatch: true,
		examples: [
			{
				title: "Switch to broadcast loudness",
				headers: { "If-Match": '"0"' },
				body: { loudness: { preset: "broadcast" } },
				response: {
					status: 200,
					body: {
						profile: {
							...DEFAULT_QC_PROFILE,
							loudness: { preset: "broadcast", ...QC_LOUDNESS_PRESETS.broadcast },
						},
						isDefault: false,
						updatedAt: T0,
						etag: String(T0),
					},
				},
			},
		],
	},
] as const satisfies readonly Operation[];
