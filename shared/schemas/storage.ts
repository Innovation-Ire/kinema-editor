// Storage: the zod schemas (the usage and cost report, storage jobs, the
// lifecycle policy, file updates, clips, timeline interchange and the path
// params) and the enums and limits they use. Registry entries and examples:
// shared/operations/storage.ts; rates for the cost maths:
// shared/storage-rates.ts.

import { z } from "zod";
import { cameraMetadataSchema } from "../camera.ts";
import {
	breadcrumbSchema,
	epochMs,
	FILE_ROLES,
	id,
	STORAGE_CLASSES,
	VIDEO_KINDS,
	videoSchema,
	videoSummarySchema,
} from "../contract.ts";
import { lazySchema } from "../lazy.ts";

// ---------------------------------------------------------------------------
// Schemas

const money = lazySchema(() => z.number().describe("US dollars a month."));

const usageSchema = lazySchema(() =>
	z.object({
		bytes: z.number().int(),
		files: z.number().int(),
	}),
);

export const storageReportSchema = lazySchema(() =>
	z
		.object({
			scope: z
				.object({ folder: z.object({ id, name: z.string(), path: z.array(breadcrumbSchema) }).nullable() })
				.describe("folder is null for the whole team (everything this caller can see)."),
			totals: usageSchema.describe("Every ready file."),
			byClass: z.array(usageSchema.extend({ storageClass: z.enum(STORAGE_CLASSES), monthlyCost: money })),
			byKind: z.array(usageSchema.extend({ kind: z.enum(VIDEO_KINDS) })),
			byRole: z.array(usageSchema.extend({ role: z.enum(FILE_ROLES) })),
			folders: z
				.array(
					usageSchema.extend({
						folder: z.object({ id, name: z.string() }),
						standardBytes: z.number().int(),
						infrequentAccessBytes: z.number().int(),
						monthlyCost: money,
					}),
				)
				.describe("The folders directly below the scope, each summed over its whole subtree, largest first."),
			cost: z.object({
				currency: z.literal("USD"),
				r2Monthly: money.describe("At today's rates."),
				r2MonthlyAfterPriceChange: money.describe("At the Standard rate in force from 2027-03-15."),
				r2MonthlyIfAllStandard: money.describe("What the same bytes would cost with no Infrequent Access."),
				muxMonthly: money.describe("Mux storage of the review encodes (before unplayed-footage discounts)."),
				totalMonthly: money,
			}),
			mux: z.object({
				assets: z.number().int(),
				minutes: z.object({ "1080p": z.number(), "2160p": z.number() }),
			}),
			pendingJobs: z.number().int().describe("Storage-class moves and verifications queued or running."),
			rates: z.record(z.string(), z.unknown()).describe("The rates used (STORAGE_RATES)."),
			generatedAt: epochMs,
		})
		.meta({ id: "StorageReport" }),
);
export type StorageReport = z.infer<typeof storageReportSchema>;

export const STORAGE_JOB_KINDS = ["storage_class", "verify"] as const;
export const STORAGE_JOB_STATUSES = ["queued", "running", "succeeded", "failed"] as const;

export const storageJobSchema = lazySchema(() =>
	z
		.object({
			id,
			kind: z.enum(STORAGE_JOB_KINDS).describe("storage_class: move between classes; verify: re-hash."),
			videoId: id,
			role: z.enum(FILE_ROLES),
			status: z.enum(STORAGE_JOB_STATUSES),
			targetClass: z.enum(STORAGE_CLASSES).nullable(),
			bytesTotal: z.number().int().nullable(),
			bytesDone: z.number().int(),
			progress: z.number().min(0).max(1).nullable().describe("bytesDone / bytesTotal."),
			result: z
				.object({
					sha256: z.string().describe("What the stored bytes hash to (hex)."),
					expected: z
						.string()
						.nullable()
						.describe("The file's sha256 before the check; null if it had none."),
					match: z.boolean().nullable().describe("null when there was nothing to compare with."),
				})
				.nullable()
				.describe("verify jobs, once succeeded."),
			error: z.string().nullable(),
			createdAt: epochMs,
			updatedAt: epochMs,
			finishedAt: epochMs.nullable(),
		})
		.meta({ id: "StorageJob" }),
);
export type StorageJob = z.infer<typeof storageJobSchema>;

export const policyRuleSchema = lazySchema(() =>
	z.object({
		id: z
			.string()
			.regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "Use lowercase letters, digits and dashes (max 40).")
			.describe("A stable name, e.g. raw-to-ia."),
		kind: z.enum(VIDEO_KINDS).describe("raw clips (keys raw/…) or cuts (keys cuts/…)."),
		infrequentAccessAfterDays: z
			.number()
			.int()
			.min(1)
			.max(3650)
			.describe("Move to Infrequent Access this many days after upload (it bills 30 days at least)."),
		enabled: z.boolean().default(true),
	}),
);

export const storagePolicySchema = lazySchema(() =>
	z
		.object({
			rules: z.array(policyRuleSchema).max(10).describe("At most one rule per kind."),
		})
		.meta({ id: "StoragePolicy" }),
);
export type StoragePolicy = z.infer<typeof storagePolicySchema>;

export const DEFAULT_STORAGE_POLICY: StoragePolicy = {
	rules: [
		{ id: "raw-to-ia", kind: "raw", infrequentAccessAfterDays: 30, enabled: true },
		{ id: "cuts-to-ia", kind: "cut", infrequentAccessAfterDays: 90, enabled: true },
	],
};

/** One R2 lifecycle rule, exactly as the Cloudflare API takes it. */
export const lifecycleRuleSchema = lazySchema(() =>
	z.object({
		id: z.string(),
		enabled: z.boolean(),
		conditions: z.object({ prefix: z.string().optional() }),
		storageClassTransitions: z
			.array(
				z.object({
					condition: z.object({ type: z.literal("Age"), maxAge: z.number().int().describe("Seconds.") }),
					storageClass: z.literal("InfrequentAccess"),
				}),
			)
			.optional(),
		abortMultipartUploadsTransition: z
			.object({ condition: z.object({ type: z.literal("Age"), maxAge: z.number().int() }) })
			.optional(),
		deleteObjectsTransition: z.record(z.string(), z.unknown()).optional(),
	}),
);
export type LifecycleRule = z.infer<typeof lifecycleRuleSchema>;

export const policyResultSchema = lazySchema(() =>
	z.object({
		policy: storagePolicySchema,
		updatedAt: epochMs.nullable().describe("null until a policy is saved."),
		appliedAt: epochMs.nullable().describe("When the rules were last written to the bucket."),
		lifecycle: z.object({
			bucket: z.string(),
			rules: z
				.array(lifecycleRuleSchema)
				.describe(
					"The bucket's complete rule set after this policy: Kinema's rules plus any others kept as they are.",
				),
			applied: z.boolean().describe("true when this call wrote them to the bucket."),
			note: z.string().describe("How they were (or can be) applied."),
			commands: z.array(z.string()).describe("Equivalent wrangler commands, for applying by hand."),
		}),
		suggested: storagePolicySchema.describe("Raw clips after 30 days, cuts after 90."),
	}),
);

export const updateFileBody = lazySchema(() =>
	z
		.object({
			storageClass: z
				.enum(STORAGE_CLASSES)
				.optional()
				.describe("Move the stored object: Standard or InfrequentAccess (needs storage:manage, admin)."),
			camera: cameraMetadataSchema
				.nullable()
				.optional()
				.describe("Replace the camera metadata (needs videos:write); null clears it."),
		})
		.refine((b) => b.storageClass !== undefined || b.camera !== undefined, {
			message: "Give storageClass, camera or both.",
		}),
);

export const CLIP_SOURCES = ["review", "original"] as const;
export const CLIP_STATUSES = ["preparing", "ready", "failed", "expired"] as const;
/** Review clips are Mux assets; they are deleted (status expired) this long after they are ready. */
export const CLIP_RETENTION_MS = 7 * 24 * 3_600_000;
export const MIN_CLIP_SECONDS = 0.5;

export const createClipBody = lazySchema(() =>
	z
		.object({
			start: z.number().min(0).describe("Seconds from the start of the video."),
			end: z.number().positive().describe("Seconds; after start, at most the duration."),
			source: z
				.enum(CLIP_SOURCES)
				.default("review")
				.describe("review: an MP4 cut from the review encode (Mux). original: the original file, ranged."),
		})
		// The tolerance absorbs float error (0.7 - 0.2 is 0.49999…).
		.refine((b) => b.end - b.start >= MIN_CLIP_SECONDS - 1e-9, {
			message: `end must be at least ${MIN_CLIP_SECONDS} s after start.`,
		}),
);

export const clipSchema = lazySchema(() =>
	z
		.object({
			id,
			videoId: id,
			source: z.enum(CLIP_SOURCES),
			start: z.number(),
			end: z.number(),
			status: z
				.enum(CLIP_STATUSES)
				.describe(
					"preparing (review clips encode in Mux), ready, failed, or expired (the review MP4 was deleted).",
				),
			url: z
				.string()
				.nullable()
				.describe("Signed URL while ready; valid until expiresAt. GET the clip for a fresh one."),
			expiresAt: epochMs.nullable(),
			filename: z.string().nullable(),
			sizeBytes: z
				.number()
				.int()
				.nullable()
				.describe("review: the MP4's size when known. original: the bytes the range spans."),
			sourceTimecode: z
				.object({ start: z.string(), end: z.string() })
				.nullable()
				.describe("Camera timecode at start and end, when the file has a start timecode."),
			original: z
				.object({
					byteRange: z
						.object({ start: z.number().int(), end: z.number().int().describe("Inclusive.") })
						.nullable()
						.describe(
							"The bytes holding the range's media samples (video and interleaved audio), from the MP4/MOV sample tables. They aren't a playable file on their own.",
						),
					allIntra: z
						.boolean()
						.nullable()
						.describe("Every frame is a keyframe (XAVC S-I, ProRes): stream copy cuts on exact frames."),
					ffmpeg: z
						.string()
						.describe("Copies the range out of the signed URL; ffmpeg reads only the bytes it needs."),
					note: z.string(),
				})
				.nullable()
				.describe("source original only."),
			error: z.string().nullable(),
			createdAt: epochMs,
			updatedAt: epochMs,
			readyAt: epochMs.nullable(),
		})
		.meta({ id: "Clip" }),
);
export type Clip = z.infer<typeof clipSchema>;

export const clipDeleteResultSchema = lazySchema(() =>
	z
		.object({
			id: z.string(),
			dryRun: z.boolean(),
			deleted: z.boolean().describe("false on a dry run."),
			clip: clipSchema.describe("The clip as it was (url null)."),
			removes: z.object({
				muxAsset: z
					.boolean()
					.describe(
						"A review clip's Mux asset (its MP4) is deleted too. Original clips own no media: the original file is never touched.",
					),
			}),
		})
		.meta({ id: "ClipDeleteResult" }),
);
export type ClipDeleteResult = z.infer<typeof clipDeleteResultSchema>;

export const TIMELINE_EXPORT_FORMATS = ["otio", "edl", "fcpxml", "xmeml", "csv"] as const;
export const TIMELINE_IMPORT_FORMATS = ["otio", "edl"] as const;
export const MAX_TIMELINE_IMPORT_CHARS = 5_000_000;

export const timelineExportQuery = lazySchema(() =>
	z.object({
		format: z
			.enum(TIMELINE_EXPORT_FORMATS)
			.default("otio")
			.describe(
				"otio (OpenTimelineIO JSON, default), edl (CMX3600 with marker lines), fcpxml (Final Cut Pro X / Resolve), xmeml (Final Cut Pro 7 XML: what Premiere Pro imports with markers) or csv.",
			),
		status: z
			.enum(["all", "open", "resolved"])
			.default("all")
			.describe("Which comments become markers: all (default), open or resolved."),
	}),
);

/** The OTIO document, loosely (apps/worker/timeline/otio.ts writes it). */
export const otioDocumentSchema = lazySchema(() =>
	z
		.object({ OTIO_SCHEMA: z.string().regex(/^Timeline\.\d+$/) })
		.loose()
		.meta({ id: "OtioDocument" }),
);

export const timelineImportBody = lazySchema(() =>
	z.object({
		format: z.enum(TIMELINE_IMPORT_FORMATS).describe("otio or edl."),
		content: z
			.union([z.string().min(1).max(MAX_TIMELINE_IMPORT_CHARS), z.record(z.string(), z.unknown())])
			.describe("The file: EDL text, or OTIO JSON as a string or an object."),
		frameRate: z
			.number()
			.positive()
			.max(240)
			.optional()
			.describe("EDL timecode rate when the file doesn't imply it (default: the cut's frame rate, else 24)."),
		mode: z
			.enum(["replace", "add"])
			.default("replace")
			.describe(
				"replace (default): the cut's links become exactly the matched clips. add: keep existing links.",
			),
	}),
);

const parsedClipSchema = lazySchema(() =>
	z.object({
		name: z.string().nullable(),
		reel: z.string().nullable(),
		filename: z.string().nullable(),
		track: z.string().nullable(),
		sourceIn: z.string().describe("Source timecode in, as the timeline gives it."),
		sourceOut: z.string(),
	}),
);

export const timelineImportResultSchema = lazySchema(() =>
	z.object({
		matched: z.array(
			z.object({
				clip: parsedClipSchema,
				video: videoSummarySchema,
				matchedBy: z
					.enum(["umid", "clip_name_timecode", "filename_timecode", "clip_name", "filename", "title"])
					.describe(
						"How the clip was matched: *_timecode means the source range lies inside the raw clip's timecode.",
					),
				sourceInSeconds: z.number().describe("Where the used range starts in the raw clip."),
				sourceOutSeconds: z.number(),
			}),
		),
		unmatched: z.array(
			z.object({
				clip: parsedClipSchema,
				reason: z.string(),
				candidateIds: z.array(id).describe("Raw clips that fit equally well (ambiguous), if any."),
			}),
		),
		links: z.array(videoSchema).describe("The cut's links after the import (before, on a dry run)."),
		applied: z.boolean().describe("false on a dry run."),
		warnings: z.array(z.string()),
	}),
);

// ---------------------------------------------------------------------------
// Params

export const videoId = lazySchema(() => z.string().min(1).describe("The video's id."));
const role = lazySchema(() =>
	z.enum(FILE_ROLES).describe("source (the original) or proxy (the review copy)."),
);
export const fileParams = lazySchema(() => z.object({ videoId, role }));
export const folderParams = lazySchema(() =>
	z.object({ folderId: z.string().min(1).describe("The folder's id.") }),
);
export const jobParams = lazySchema(() =>
	z.object({ storageJobId: z.string().min(1).describe("The job's id.") }),
);
export const clipParams = lazySchema(() =>
	z.object({ clipId: z.string().min(1).describe("The clip's id.") }),
);
