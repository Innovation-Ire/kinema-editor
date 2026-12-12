// Registry entries for storage: the usage and cost dashboard, storage classes
// (per file and by lifecycle policy), checksum verification, storage jobs,
// clip export (review MP4 or original with byte-range hints) and timeline
// interchange (comments out as markers; an edit's OTIO/EDL in as links).
// Schemas: shared/schemas/storage.ts. Rates: shared/storage-rates.ts. Routes:
// apps/worker/api/storage.ts (the dashboard), storage-classes.ts,
// storage-policy.ts, clips.ts and video-timeline.ts.

import { z } from "zod";
import { videoFileSchema } from "../contract.ts";
import { lazySchema } from "../lazy.ts";
import type { Operation } from "../operations.ts";
import { dryRunQuery } from "../query.ts";
import {
	CLIP_RETENTION_MS,
	type Clip,
	clipDeleteResultSchema,
	clipParams,
	clipSchema,
	createClipBody,
	DEFAULT_STORAGE_POLICY,
	fileParams,
	folderParams,
	jobParams,
	MIN_CLIP_SECONDS,
	otioDocumentSchema,
	policyResultSchema,
	type StorageJob,
	type StorageReport,
	storageJobSchema,
	storagePolicySchema,
	storageReportSchema,
	timelineExportQuery,
	timelineImportBody,
	timelineImportResultSchema,
	updateFileBody,
	videoId,
} from "../schemas/storage.ts";
import { GB, STORAGE_RATES } from "../storage-rates.ts";
import {
	EX_COMMENT,
	EX_FOLDER,
	EX_RAW,
	EX_SUBFOLDER,
	EX_VIDEO,
	exError,
	exFile,
	summary,
	T0,
} from "./examples.ts";

/** ?dryRun on the storage writes, described for them. */
const storageDryRunQuery = lazySchema(() =>
	z.object({ dryRun: dryRunQuery.dryRun.describe("true: say what would change; change nothing.") }),
);

// ---------------------------------------------------------------------------
// Examples

const EX_RATES = STORAGE_RATES as unknown as Record<string, unknown>;
const TB = 1000 * GB;

const EX_REPORT: StorageReport = {
	scope: { folder: null },
	totals: { bytes: 5 * TB, files: 812 },
	byClass: [
		{ storageClass: "Standard", bytes: 1 * TB, files: 160, monthlyCost: 15 },
		{ storageClass: "InfrequentAccess", bytes: 4 * TB, files: 652, monthlyCost: 40 },
	],
	byKind: [
		{ kind: "raw", bytes: 4.4 * TB, files: 700 },
		{ kind: "cut", bytes: 0.6 * TB, files: 112 },
	],
	byRole: [
		{ role: "source", bytes: 4.9 * TB, files: 760 },
		{ role: "proxy", bytes: 0.1 * TB, files: 52 },
	],
	folders: [
		{
			folder: { id: EX_FOLDER.id, name: EX_FOLDER.name },
			bytes: 3 * TB,
			files: 500,
			standardBytes: 0.5 * TB,
			infrequentAccessBytes: 2.5 * TB,
			monthlyCost: 32.5,
		},
	],
	cost: {
		currency: "USD",
		r2Monthly: 55,
		r2MonthlyAfterPriceChange: 58.5,
		r2MonthlyIfAllStandard: 75,
		muxMonthly: 12.4,
		totalMonthly: 67.4,
	},
	mux: { assets: 640, minutes: { "1080p": 3100, "2160p": 323 } },
	pendingJobs: 0,
	rates: EX_RATES,
	generatedAt: T0,
};

const EX_IA_SOURCE = {
	...exFile("source"),
	storageClass: "InfrequentAccess" as const,
	verifiedAt: null,
	verification: null,
	camera: null,
};

const EX_JOB: StorageJob = {
	id: "sj_7a1c",
	kind: "storage_class",
	videoId: EX_VIDEO.id,
	role: "source",
	status: "queued",
	targetClass: "InfrequentAccess",
	bytesTotal: 21_474_836_480,
	bytesDone: 0,
	progress: 0,
	result: null,
	error: null,
	createdAt: T0,
	updatedAt: T0,
	finishedAt: null,
};

const EX_VERIFY_JOB: StorageJob = {
	...EX_JOB,
	id: "sj_9f02",
	kind: "verify",
	targetClass: null,
	status: "succeeded",
	bytesDone: 21_474_836_480,
	progress: 1,
	result: {
		sha256: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
		expected: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
		match: true,
	},
	updatedAt: T0 + 420_000,
	finishedAt: T0 + 420_000,
};

const EX_CAMERA = {
	source: "sony_xml" as const,
	clipName: "C0040",
	reel: "C0040",
	startTimecode: "00:03:41:12",
	timecodeRate: 24,
	dropFrame: false,
	frameRate: 23.976023976023978,
	captureFrameRate: 23.976023976023978,
	durationFrames: 540,
	captureGamma: "s-log3-cine",
	captureGamut: "s-gamut3-cine",
	codingEquations: "rec709",
	cameraManufacturer: "Sony",
	cameraModel: "ILME-FX3A",
	cameraSerial: null,
	lens: "28-105mm F2.8 DG DN | Art 024",
	videoCodec: "AVC_3840_2160_H422IP@L51",
	width: 3840,
	height: 2160,
	recordedAt: T0 - 86_400_000,
	umid: null,
	lut: "SL3SG3Ctos709.cube",
};

const signedR2 = (key: string) =>
	`https://acct.r2.cloudflarestorage.com/kinema/${key}?X-Amz-Expires=3600&X-Amz-Signature=…`;

const EX_ORIGINAL_CLIP: Clip = {
	id: "clp_2b9e",
	videoId: EX_RAW.id,
	source: "original",
	start: 600,
	end: 640,
	status: "ready",
	url: signedR2(`raw/${EX_RAW.id}/source/C0040.MP4`),
	expiresAt: T0 + 3_600_000,
	filename: "C0040.MP4",
	sizeBytes: 3_011_234_816,
	sourceTimecode: { start: "00:13:40:20", end: "00:14:20:19" },
	original: {
		byteRange: { start: 45_168_001_024, end: 48_179_235_839 },
		allIntra: true,
		ffmpeg: `ffmpeg -ss 600 -to 640 -i '${signedR2(`raw/${EX_RAW.id}/source/C0040.MP4`)}' -map 0 -c copy C0040_600-640.mp4`,
		note: "Every frame is a keyframe, so stream copy cuts on exact frames. ffmpeg range-reads the moov index and this span only.",
	},
	error: null,
	createdAt: T0,
	updatedAt: T0,
	readyAt: T0,
};

const EX_REVIEW_CLIP: Clip = {
	...EX_ORIGINAL_CLIP,
	id: "clp_51aa",
	videoId: EX_VIDEO.id,
	source: "review",
	start: 12,
	end: 27.5,
	status: "preparing",
	url: null,
	expiresAt: null,
	filename: "Launch film 00:00:12-00:00:27.mp4",
	sizeBytes: null,
	sourceTimecode: null,
	original: null,
};

const EX_POLICY_RESULT = {
	policy: DEFAULT_STORAGE_POLICY,
	updatedAt: T0,
	appliedAt: null,
	lifecycle: {
		bucket: "kinema",
		rules: [
			{
				id: "Default Multipart Abort Rule",
				enabled: true,
				conditions: {},
				abortMultipartUploadsTransition: { condition: { type: "Age" as const, maxAge: 604_800 } },
			},
			{
				id: "kinema-raw-to-ia",
				enabled: true,
				conditions: { prefix: "raw/" },
				storageClassTransitions: [
					{
						condition: { type: "Age" as const, maxAge: 2_592_000 },
						storageClass: "InfrequentAccess" as const,
					},
				],
			},
			{
				id: "kinema-cuts-to-ia",
				enabled: true,
				conditions: { prefix: "cuts/" },
				storageClassTransitions: [
					{
						condition: { type: "Age" as const, maxAge: 7_776_000 },
						storageClass: "InfrequentAccess" as const,
					},
				],
			},
		],
		applied: false,
		note: "Dry run: nothing was written to the bucket.",
		commands: [
			"wrangler r2 bucket lifecycle add kinema kinema-raw-to-ia raw/ --ia-transition-days 30 --force",
			"wrangler r2 bucket lifecycle add kinema kinema-cuts-to-ia cuts/ --ia-transition-days 90 --force",
		],
	},
	suggested: DEFAULT_STORAGE_POLICY,
};

const EX_IMPORT_CLIP = {
	name: "C0040",
	reel: "C0040",
	filename: "C0040.MP4",
	track: "V1",
	sourceIn: "00:03:45:00",
	sourceOut: "00:03:52:12",
};

// ---------------------------------------------------------------------------

export const STORAGE_OPERATIONS = [
	{
		id: "storage.get",
		method: "GET",
		path: "/storage",
		scope: "folders:read",
		access: "filtered",
		summary: "Get storage usage and monthly cost for the team",
		description:
			"Bytes of every ready file by R2 storage class (Standard, InfrequentAccess), by video kind and by role (original vs review copy), the top-level folders each summed over their whole subtree, and the monthly cost at current rates: R2 now and after the 2027-03-15 Standard price change, what it would cost with everything in Standard, and the Mux storage of the review encodes (from the minutes encoded at 1080p and 4K). A key limited to some folders or kinds sees only those. For one folder's subtree use GET /folders/:folderId/storage. Classes reflect the last sync with the bucket (hourly), so a lifecycle move can take an hour to show.",
		status: 200,
		response: lazySchema(() => z.object({ storage: storageReportSchema })),
		events: [],
		examples: [{ response: { status: 200, body: { storage: EX_REPORT } } }],
	},
	{
		id: "storage.folder",
		method: "GET",
		path: "/folders/:folderId/storage",
		scope: "folders:read",
		access: "path",
		summary: "Get storage usage and monthly cost for a folder's subtree",
		description:
			"The same report as GET /storage for one folder and everything below it; `folders` lists its direct subfolders, each summed over their subtrees, largest first. Cheaper than GET /folders/:folderId?expand=storage when you also need classes and cost.",
		params: folderParams,
		status: 200,
		response: lazySchema(() => z.object({ storage: storageReportSchema })),
		events: [],
		examples: [
			{
				params: { folderId: EX_FOLDER.id },
				response: {
					status: 200,
					body: {
						storage: {
							...EX_REPORT,
							scope: {
								folder: {
									id: EX_FOLDER.id,
									name: EX_FOLDER.name,
									path: [{ id: EX_FOLDER.id, name: EX_FOLDER.name }],
								},
							},
							folders: [
								{ ...EX_REPORT.folders[0], folder: { id: EX_SUBFOLDER.id, name: EX_SUBFOLDER.name } },
							],
						},
					},
				},
			},
		],
	},
	{
		id: "files.update",
		method: "PATCH",
		path: "/videos/:videoId/files/:role",
		scope: "videos:write",
		access: "path",
		minRole: "member",
		summary: "Move a file between storage classes, or set its camera metadata",
		description: `storageClass moves the stored object in place between Standard and InfrequentAccess (needs storage:manage, which only admins hold). Infrequent Access costs $0.01/GB-month instead of $0.015 but bills 30 days at least and $0.01/GB for every read (downloads, Mux re-encodes, verification). Files up to 5 GiB move at once (one CopyObject) and the response shows the new class; larger ones are copied part by part in a queued job: the response has job (poll GET /storage/jobs/:storageJobId) and the class changes when it succeeds. Emits file.storage_class.changed when the class changes. camera replaces the file's camera metadata (needs videos:write), e.g. from a Sony XML sidecar the upload didn't include; it emits video.updated. Asking for the class the file already has changes nothing. 409 not_ready unless the file is ready; 409 conflict while another move of the file is running.`,
		params: fileParams,
		body: updateFileBody,
		bodyScopes: { storageClass: "storage:manage", camera: "videos:write" },
		status: 200,
		response: lazySchema(() => z.object({ file: videoFileSchema, job: storageJobSchema.nullable() })),
		events: ["file.storage_class.changed", "video.updated"],
		errors: ["not_ready", "conflict", "storage_error"],
		examples: [
			{
				title: "A large original: queued",
				params: { videoId: EX_VIDEO.id, role: "source" },
				body: { storageClass: "InfrequentAccess" },
				response: {
					status: 200,
					body: { file: { ...EX_IA_SOURCE, storageClass: "Standard" }, job: EX_JOB },
				},
			},
			{
				title: "Camera metadata from a sidecar",
				params: { videoId: EX_RAW.id, role: "source" },
				body: { camera: EX_CAMERA },
				response: { status: 200, body: { file: { ...EX_IA_SOURCE, camera: EX_CAMERA }, job: null } },
			},
		],
	},
	{
		id: "files.verify",
		method: "POST",
		path: "/videos/:videoId/files/:role/verify",
		scope: "storage:manage",
		access: "path",
		minRole: "admin",
		summary: "Re-hash a stored file and compare it with its SHA-256",
		description:
			"Queues a job that streams the stored object through SHA-256 and records verifiedAt and verification on the file: match, mismatch (also emits file.checksum.mismatch) or recorded (the file had no sha256, so the computed one is stored as its sha256). Reads the whole object: about 7 minutes per 100 GB, and $0.01/GB from Infrequent Access. Poll GET /storage/jobs/:storageJobId. A verification already queued or running for the file is returned instead of starting another. 409 not_ready unless the file is ready.",
		params: fileParams,
		status: 202,
		response: lazySchema(() => z.object({ job: storageJobSchema })),
		events: [],
		errors: ["not_ready"],
		examples: [
			{
				params: { videoId: EX_VIDEO.id, role: "source" },
				response: {
					status: 202,
					body: {
						job: {
							...EX_VERIFY_JOB,
							status: "queued",
							bytesDone: 0,
							progress: 0,
							result: null,
							finishedAt: null,
						},
					},
				},
			},
		],
	},
	{
		id: "storage.get_job",
		method: "GET",
		path: "/storage/jobs/:storageJobId",
		scope: "videos:read",
		access: "path",
		summary: "Get a storage job's progress and result",
		description:
			"A storage-class move or a verification: status (queued, running, succeeded, failed), bytesDone of bytesTotal and, for a finished verification, the computed sha256 and whether it matched. Jobs resume where they stopped if the queue restarts them.",
		params: jobParams,
		status: 200,
		response: lazySchema(() => z.object({ job: storageJobSchema })),
		events: [],
		examples: [
			{ params: { storageJobId: EX_VERIFY_JOB.id }, response: { status: 200, body: { job: EX_VERIFY_JOB } } },
		],
	},
	{
		id: "storage.get_policy",
		method: "GET",
		path: "/storage/policy",
		scope: "storage:manage",
		access: "refused",
		minRole: "admin",
		summary: "Get the storage-class lifecycle policy",
		description:
			"The team's policy (which kinds move to Infrequent Access after how many days) and the bucket's full lifecycle rule set it maps to, with the wrangler commands that apply it. Rules move objects one way only: back to Standard needs PATCH /videos/:videoId/files/:role.",
		status: 200,
		response: policyResultSchema,
		events: [],
		examples: [{ response: { status: 200, body: EX_POLICY_RESULT } }],
	},
	{
		id: "storage.set_policy",
		method: "PUT",
		path: "/storage/policy",
		scope: "storage:manage",
		access: "refused",
		minRole: "admin",
		summary: "Replace the storage-class lifecycle policy",
		description:
			"Saves the policy and writes it to the bucket as R2 lifecycle rules (prefix raw/ for raw clips, cuts/ for cuts; age counted from upload). Rules Kinema didn't make, such as the default multipart-abort rule, are kept as they are. Writing needs the Worker secret R2_LIFECYCLE_API_TOKEN (a Cloudflare API token with Workers R2 Storage Write); without it the policy is saved and the response gives the wrangler commands to apply it. ?dryRun=true saves nothing and shows the rules. The hourly sync then records the classes objects move to.",
		query: storageDryRunQuery,
		body: storagePolicySchema,
		dryRun: true,
		status: 200,
		response: policyResultSchema,
		events: [],
		errors: ["storage_error"],
		examples: [
			{
				query: { dryRun: true },
				body: DEFAULT_STORAGE_POLICY,
				response: { status: 200, body: EX_POLICY_RESULT },
			},
		],
	},
	{
		id: "clips.create",
		method: "POST",
		path: "/videos/:videoId/clips",
		scope: "media:export",
		access: "path",
		minRole: "member",
		summary: "Export a time range as a file: a review MP4 or the original's range",
		description: `source review (default): Mux cuts the range from the review encode into a new MP4 (frame-accurate, re-encoded); status preparing until it is ready (usually well under a minute per minute of clip; clip.ready fires), then GET /clips/:clipId returns a signed URL. Each review clip is a small Mux asset, deleted ${CLIP_RETENTION_MS / 86_400_000} days later (status expired). source original: no encode; ready at once with a signed URL of the original, the range's sourceTimecode, the exact byte range of its samples (read from the MP4/MOV sample tables) and an ffmpeg command that copies just that range (ffmpeg range-reads the index and those bytes; with an all-intra codec like XAVC S-I or ProRes every frame is a cut point). start and end are seconds (end - start ≥ ${MIN_CLIP_SECONDS}), within the duration. 409 not_ready while the video (review) or the original file isn't ready.`,
		params: lazySchema(() => z.object({ videoId })),
		body: createClipBody,
		status: 201,
		response: lazySchema(() => z.object({ clip: clipSchema })),
		events: [],
		errors: ["not_ready", "mux_error"],
		examples: [
			{
				title: "A review MP4",
				params: { videoId: EX_VIDEO.id },
				body: { start: 12, end: 27.5, source: "review" },
				response: { status: 201, body: { clip: EX_REVIEW_CLIP } },
			},
			{
				title: "40 seconds of a 90 GB original",
				params: { videoId: EX_RAW.id },
				body: { start: 600, end: 640, source: "original" },
				response: { status: 201, body: { clip: EX_ORIGINAL_CLIP } },
			},
		],
	},
	{
		id: "clips.get",
		method: "GET",
		path: "/clips/:clipId",
		scope: "media:export",
		access: "path",
		summary: "Get a clip's status and a fresh signed URL",
		description:
			"Status of an exported clip; once ready, a signed URL valid for an hour (original) or six hours (review). Poll every few seconds while preparing, or wait for clip.ready.",
		params: clipParams,
		status: 200,
		response: lazySchema(() => z.object({ clip: clipSchema })),
		events: [],
		examples: [
			{
				params: { clipId: EX_REVIEW_CLIP.id },
				response: {
					status: 200,
					body: {
						clip: {
							...EX_REVIEW_CLIP,
							status: "ready",
							url: "https://stream.mux.com/a4nOgmx/highest.mp4?token=eyJhbGciOiJSUzI1NiJ9…",
							expiresAt: T0 + 6 * 3_600_000,
							sizeBytes: 18_334_112,
							readyAt: T0 + 40_000,
						},
					},
				},
			},
		],
	},
	{
		id: "clips.delete",
		method: "DELETE",
		path: "/clips/:clipId",
		scope: "media:export",
		access: "path",
		minRole: "member",
		summary: "Delete an exported clip",
		description: `Deletes the clip record and, for a review clip, its Mux asset (the MP4 stops working at once instead of at expiry, ${CLIP_RETENTION_MS / 86_400_000} days after it was ready). An original clip is only a pointer into the original file, so deleting it frees nothing and never touches the original. Works in any status (preparing, ready, failed, expired). ?dryRun=true deletes nothing and says what would go. Emits clip.deleted. 502 mux_error if Mux refuses the delete (nothing is removed; try again).`,
		params: clipParams,
		query: storageDryRunQuery,
		status: 200,
		response: clipDeleteResultSchema,
		events: ["clip.deleted"],
		dryRun: true,
		errors: ["not_found", "mux_error"],
		examples: [
			{
				params: { clipId: EX_REVIEW_CLIP.id },
				response: {
					status: 200,
					body: {
						id: EX_REVIEW_CLIP.id,
						dryRun: false,
						deleted: true,
						clip: EX_REVIEW_CLIP,
						removes: { muxAsset: true },
					},
				},
			},
			{
				title: "Dry run of an original clip",
				params: { clipId: EX_ORIGINAL_CLIP.id },
				query: { dryRun: true },
				response: {
					status: 200,
					body: {
						id: EX_ORIGINAL_CLIP.id,
						dryRun: true,
						deleted: false,
						clip: { ...EX_ORIGINAL_CLIP, url: null, expiresAt: null },
						removes: { muxAsset: false },
					},
				},
			},
		],
	},
	{
		id: "timeline.export",
		method: "GET",
		path: "/videos/:videoId/timeline",
		scope: "comments:read",
		access: "path",
		summary: "Export the video's comments as timeline markers (OTIO, EDL, FCPXML, FCP7 XML, CSV)",
		description:
			"One clip (the video's original file) with a marker per top-level comment at its source timecode (the file's camera start timecode plus the comment's time, at its rate; 00:00:00:00 without camera metadata). Range comments become ranged markers. Each marker carries the author, the text and replies, the resolved state (red open, green resolved) and the comment id. format=xmeml (Final Cut Pro 7 XML) is the one Premiere Pro imports with markers; fcpxml suits Final Cut Pro and Resolve; otio (JSON) suits Resolve and OpenTimelineIO scripts; edl and csv are plain text. status=open keeps only unresolved notes.",
		params: lazySchema(() => z.object({ videoId })),
		query: timelineExportQuery,
		status: 200,
		response: otioDocumentSchema,
		alsoReturns: [
			"text/plain (format=edl)",
			"application/xml (format=fcpxml, xmeml)",
			"text/csv (format=csv)",
		],
		events: [],
		examples: [
			{
				params: { videoId: EX_VIDEO.id },
				query: { format: "otio", status: "open" },
				response: {
					status: 200,
					body: {
						OTIO_SCHEMA: "Timeline.1",
						name: EX_VIDEO.title,
						tracks: { OTIO_SCHEMA: "Stack.1", children: ["…"] },
						metadata: { kinema: { videoId: EX_VIDEO.id, commentIds: [EX_COMMENT.id] } },
					},
				},
			},
		],
	},
	{
		id: "timeline.import",
		method: "POST",
		path: "/videos/:videoId/timeline",
		scope: "timeline:write",
		access: "path",
		minRole: "member",
		summary: "Import an OTIO or EDL timeline and link the cut to the raw clips it uses",
		description:
			"Reads the clips an edit uses and finds the raw clips they came from: by UMID, else by camera clip name / reel / original file name (case and extension ignored) with the source timecode inside the raw clip's timecode, else by name alone. Clips that match nothing, or several raw clips equally, come back in unmatched with the reason. mode replace (default) makes the cut's links exactly the matched raw clips you can see; add keeps the others. Only raw clips the key can see are candidates. ?dryRun=true matches without changing links. Emits video.updated when links change. 400 invalid_body when the file can't be parsed (the message names the line or field); 400 invalid_version unless the video is a cut.",
		params: lazySchema(() => z.object({ videoId })),
		query: storageDryRunQuery,
		body: timelineImportBody,
		dryRun: true,
		status: 200,
		response: timelineImportResultSchema,
		events: ["video.updated"],
		errors: ["invalid_version"],
		examples: [
			{
				params: { videoId: EX_VIDEO.id },
				body: {
					format: "edl",
					content:
						"TITLE: Launch v3\nFCM: NON-DROP FRAME\n\n001  C0040    V     C        00:03:45:00 00:03:52:12 01:00:00:00 01:00:07:12\n* FROM CLIP NAME: C0040.MP4\n",
				},
				response: {
					status: 200,
					body: {
						matched: [
							{
								clip: EX_IMPORT_CLIP,
								video: summary(EX_RAW),
								matchedBy: "clip_name_timecode",
								sourceInSeconds: 3.504,
								sourceOutSeconds: 11.011,
							},
						],
						unmatched: [],
						links: [EX_RAW],
						applied: true,
						warnings: [],
					},
				},
			},
			{
				title: "Not a cut",
				params: { videoId: EX_RAW.id },
				body: { format: "edl", content: "TITLE: x\n" },
				response: {
					status: 400,
					body: exError("invalid_version", "Only cuts link to raw clips; this is a raw clip."),
				},
			},
		],
	},
] as const satisfies readonly Operation[];
