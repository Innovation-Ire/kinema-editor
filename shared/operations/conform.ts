// Registry entries for offline editing: a conform map (the clips an editor
// relinks to, with their camera names, source timecode and checksums) plus a
// signed proxy URL per clip, for a folder or a selection of videos, as JSON,
// CSV or an Avid ALE; and asking Mux for MP4 review renditions for clips
// that have no proxy file. Routes: apps/worker/api/conform.ts.

import { z } from "zod";
import { FILE_STATUSES, STORAGE_CLASSES, VIDEO_KINDS } from "../contract.ts";
import { lazySchema } from "../lazy.ts";
import type { Operation } from "../operations.ts";
import { boolParam } from "../query.ts";
import { EX_FOLDER, EX_RAW, EX_SUBFOLDER, exError, T0 } from "./examples.ts";

// ---------------------------------------------------------------------------
// Limits

/** Clips in one conform map page. */
export const MAX_CONFORM_CLIPS = 1000;
/** Videos one POST /conform/proxies call asks Mux about. */
export const MAX_PREPARE_PROXIES = 100;
/** How long the signed proxy and original URLs in a map last. */
export const CONFORM_URL_TTL_SECONDS = 6 * 60 * 60;

export const CONFORM_FORMATS = ["json", "csv", "ale"] as const;
export type ConformFormat = (typeof CONFORM_FORMATS)[number];
export const CONFORM_KINDS = [...VIDEO_KINDS, "all"] as const;
/** Mux static rendition resolutions offered as proxies (never upscaled). */
export const PROXY_RESOLUTIONS = ["720p", "540p", "1080p", "highest"] as const;
export type ProxyResolution = (typeof PROXY_RESOLUTIONS)[number];

// ---------------------------------------------------------------------------
// Schemas

export const PROXY_STATUSES = ["ready", "preparing", "missing", "unavailable"] as const;
export type ProxyStatus = (typeof PROXY_STATUSES)[number];

export const conformProxySchema = lazySchema(() =>
	z
		.object({
			status: z
				.enum(PROXY_STATUSES)
				.describe(
					"ready: url is set. preparing: Mux is making the MP4 rendition; ask again in a minute. missing: no proxy file and no rendition requested (POST /conform/proxies). unavailable: neither is possible (detail says why).",
				),
			source: z
				.enum(["file", "rendition"])
				.nullable()
				.describe(
					"file: the proxy file uploaded with the clip (role proxy). rendition: an MP4 of the Mux review encode.",
				),
			filename: z
				.string()
				.nullable()
				.describe(
					"Save it under this name: the original's name with the proxy's extension, so NLEs relink proxy and original by name.",
				),
			sizeBytes: z.number().int().nullable(),
			width: z.number().int().nullable(),
			height: z.number().int().nullable(),
			url: z
				.string()
				.nullable()
				.describe("Signed GET URL while status is ready (and the map asked for urls)."),
			expiresAt: z.number().int().nullable().describe("When url stops working, epoch ms."),
			detail: z.string().nullable().describe("Why the proxy is missing or unavailable."),
		})
		.meta({ id: "ConformProxy" }),
);
export type ConformProxy = z.infer<typeof conformProxySchema>;

export const conformOriginalSchema = lazySchema(() =>
	z
		.object({
			status: z.enum(FILE_STATUSES),
			filename: z.string().nullable().describe("The camera file's name, e.g. C0040.MP4."),
			sizeBytes: z.number().int().nullable(),
			sha256: z.string().nullable().describe("Hex SHA-256 the uploader sent (or storage computed)."),
			verification: z
				.enum(["match", "mismatch", "recorded"])
				.nullable()
				.describe(
					"Last re-hash of the stored bytes: match, mismatch, or recorded (no uploaded hash to compare).",
				),
			verifiedAt: z.number().int().nullable(),
			storageClass: z.enum(STORAGE_CLASSES).nullable(),
			url: z.string().nullable().describe("Signed GET URL, only with originals=true and a ready original."),
			expiresAt: z.number().int().nullable(),
		})
		.meta({ id: "ConformOriginal" }),
);

export const conformClipSchema = lazySchema(() =>
	z
		.object({
			videoId: z.string(),
			title: z.string(),
			kind: z.enum(VIDEO_KINDS),
			folderId: z.string(),
			folderPath: z
				.string()
				.describe(
					'Folders between the map\'s folder and the clip, "/"-separated ("" directly in it). For a selection, from the top folder the caller can see.',
				),
			reel: z.string().describe("Reel / tape name: camera reel, else clip name, else the original's name."),
			clipName: z.string().describe("Camera clip name (C0040), else the original's name without extension."),
			startTimecode: z
				.string()
				.nullable()
				.describe("Source timecode of the first frame, HH:MM:SS:FF (; before frames in drop frame)."),
			endTimecode: z
				.string()
				.nullable()
				.describe("Timecode just after the last frame (exclusive), as ALE End."),
			timecodeRate: z.number().int().nullable().describe("Timecode frames per second (24 for 23.976p)."),
			dropFrame: z.boolean(),
			frameRate: z.number().nullable().describe("Playback frames per second, e.g. 23.976."),
			durationSeconds: z.number().nullable(),
			durationFrames: z.number().int().nullable(),
			width: z.number().int().nullable(),
			height: z.number().int().nullable(),
			codec: z
				.string()
				.nullable()
				.describe(
					"The original's codec as the camera reported it (e.g. AVC_3840_2160_H422IP@L51), else Mux's.",
				),
			camera: z.string().nullable().describe("Camera model, e.g. ILME-FX3A."),
			umid: z.string().nullable().describe("SMPTE UMID, when the camera wrote one."),
			original: conformOriginalSchema,
			proxy: conformProxySchema,
		})
		.meta({ id: "ConformClip" }),
);
export type ConformClip = z.infer<typeof conformClipSchema>;

export const conformSummarySchema = lazySchema(() =>
	z
		.object({
			clips: z.number().int().describe("Clips on this page."),
			proxiesReady: z.number().int(),
			proxiesPreparing: z.number().int(),
			proxiesMissing: z.number().int(),
			proxiesUnavailable: z.number().int(),
			proxyBytes: z.number().int().describe("Sum of the ready proxies' known sizes."),
			originalBytes: z.number().int(),
		})
		.meta({ id: "ConformSummary" }),
);

export const conformMapSchema = lazySchema(() =>
	z
		.object({
			folder: z
				.object({ id: z.string(), name: z.string() })
				.nullable()
				.describe("The folder the map is for; null for a selection."),
			generatedAt: z.number().int(),
			summary: conformSummarySchema,
			data: z.array(conformClipSchema).describe("Clips ordered by folder path, then title."),
			nextCursor: z.string().nullable().describe("Pass as cursor for the next page; null on the last page."),
		})
		.meta({ id: "ConformMap" }),
);
export type ConformMap = z.infer<typeof conformMapSchema>;

const mapOptions = {
	format: lazySchema(() =>
		z
			.enum(CONFORM_FORMATS)
			.default("json")
			.describe(
				"json (default): ConformMap. csv: one row per clip with every field and the URLs. ale: an Avid Log Exchange file (tab-delimited Heading, Column, Data) that Avid, Resolve and Premiere import as clip metadata.",
			),
	),
	originals: lazySchema(() =>
		boolParam
			.optional()
			.describe("true: also sign a URL for each original (they can be very large). Default false."),
	),
	urls: lazySchema(() =>
		boolParam
			.optional()
			.describe("false: skip signing proxy URLs (just the metadata, e.g. for an ALE). Default true."),
	),
	limit: lazySchema(() =>
		z.coerce
			.number()
			.int()
			.min(1)
			.max(MAX_CONFORM_CLIPS)
			.default(MAX_CONFORM_CLIPS)
			.describe(`Clips per page, 1 to ${MAX_CONFORM_CLIPS}. Default ${MAX_CONFORM_CLIPS}.`),
	),
	cursor: lazySchema(() =>
		z
			.string()
			.min(1)
			.max(1000)
			.optional()
			.describe(
				"nextCursor from the previous page. For csv and ale it comes in the Kinema-Next-Cursor header.",
			),
	),
};

export const conformFolderQuery = lazySchema(() =>
	z.object({
		kind: z
			.enum(CONFORM_KINDS)
			.default("raw")
			.describe("raw (default): camera clips. cut: the latest version of each cut. all: both."),
		recursive: boolParam
			.optional()
			.describe("false: only videos directly in the folder. Default true (subfolders too)."),
		...mapOptions,
	}),
);

export const conformSelectionBody = lazySchema(() =>
	z.object({
		videoIds: z
			.array(z.string().min(1))
			.min(1)
			.max(MAX_CONFORM_CLIPS)
			.describe(`The videos, 1 to ${MAX_CONFORM_CLIPS}; the map keeps this order.`),
		format: mapOptions.format,
		originals: mapOptions.originals,
		urls: mapOptions.urls,
	}),
);

export const prepareProxiesBody = lazySchema(() =>
	z
		.object({
			folderId: z
				.string()
				.min(1)
				.optional()
				.describe("Every raw clip in this folder and its subfolders (or give videoIds)."),
			videoIds: z
				.array(z.string().min(1))
				.min(1)
				.max(MAX_PREPARE_PROXIES)
				.optional()
				.describe(`These videos, at most ${MAX_PREPARE_PROXIES}.`),
			resolution: z
				.enum(PROXY_RESOLUTIONS)
				.default("720p")
				.describe(
					"MP4 resolution: 720p (default), 540p, 1080p, or highest (the encode's own size). Mux never upscales: a smaller source is unavailable at that size.",
				),
		})
		.refine((b) => (b.folderId === undefined) !== (b.videoIds === undefined), {
			message: "Give folderId or videoIds, not both.",
		}),
);

export const prepareProxiesResultSchema = lazySchema(() =>
	z
		.object({
			requested: z.number().int().describe("Renditions asked for in this call (Mux bills these)."),
			data: z
				.array(z.object({ videoId: z.string(), proxy: conformProxySchema }))
				.describe("Each considered clip and its proxy now (urls are not signed here; read the conform map)."),
			remaining: z
				.number()
				.int()
				.describe(
					`Clips past the first ${MAX_PREPARE_PROXIES} still without a proxy; call again to continue.`,
				),
		})
		.meta({ id: "PrepareProxiesResult" }),
);

// ---------------------------------------------------------------------------
// Examples

const EXPIRES = T0 + CONFORM_URL_TTL_SECONDS * 1000;

const EX_CLIP: ConformClip = {
	videoId: EX_RAW.id,
	title: "C0040",
	kind: "raw",
	folderId: EX_SUBFOLDER.id,
	folderPath: EX_SUBFOLDER.name,
	reel: "C0040",
	clipName: "C0040",
	startTimecode: "00:18:40:00",
	endTimecode: "00:22:13:00",
	timecodeRate: 24,
	dropFrame: false,
	frameRate: 23.976,
	durationSeconds: 213.213,
	durationFrames: 5112,
	width: 3840,
	height: 2160,
	codec: "AVC_3840_2160_H422IP@L51",
	camera: "ILME-FX3A",
	umid: null,
	original: {
		status: "ready",
		filename: "C0040.MP4",
		sizeBytes: 5_368_709_120,
		sha256: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
		verification: "match",
		verifiedAt: T0 - 3_600_000,
		storageClass: "Standard",
		url: null,
		expiresAt: null,
	},
	proxy: {
		status: "ready",
		source: "file",
		filename: "C0040.mp4",
		sizeBytes: 210_763_776,
		width: 1280,
		height: 720,
		url: `https://acct.r2.cloudflarestorage.com/kinema/raw/${EX_RAW.id}/proxy/C0040_proxy.mp4?X-Amz-Expires=21600&X-Amz-Signature=…`,
		expiresAt: EXPIRES,
		detail: null,
	},
};

const EX_CLIP_RENDITION: ConformClip = {
	...EX_CLIP,
	videoId: "v_raw_a002",
	title: "C0041",
	reel: "C0041",
	clipName: "C0041",
	startTimecode: "00:22:20:00",
	endTimecode: "00:22:51:12",
	durationSeconds: 31.5,
	durationFrames: 756,
	original: {
		...EX_CLIP.original,
		filename: "C0041.MP4",
		sizeBytes: 790_000_000,
		sha256: null,
		verification: null,
	},
	proxy: {
		status: "ready",
		source: "rendition",
		filename: "C0041.mp4",
		sizeBytes: 31_457_280,
		width: 1280,
		height: 720,
		url: "https://stream.mux.com/a4nOgmxGWg6gULfcBbAa00gXyfcwPnAFldF8RdsNyk8M/720p.mp4?token=eyJhbGciOiJSUzI1NiJ9…",
		expiresAt: EXPIRES,
		detail: null,
	},
};

const EX_CLIP_MISSING: ConformClip = {
	...EX_CLIP,
	videoId: "v_raw_a003",
	title: "C0042",
	reel: "C0042",
	clipName: "C0042",
	startTimecode: "00:23:02:00",
	endTimecode: "00:23:10:00",
	durationSeconds: 8.008,
	durationFrames: 192,
	original: { ...EX_CLIP.original, filename: "C0042.MP4", sizeBytes: 200_000_000 },
	proxy: {
		status: "missing",
		source: null,
		filename: null,
		sizeBytes: null,
		width: null,
		height: null,
		url: null,
		expiresAt: null,
		detail: "No proxy file. POST /conform/proxies makes an MP4 of the review encode.",
	},
};

const EX_MAP: ConformMap = {
	folder: { id: EX_FOLDER.id, name: EX_FOLDER.name },
	generatedAt: T0,
	summary: {
		clips: 3,
		proxiesReady: 2,
		proxiesPreparing: 0,
		proxiesMissing: 1,
		proxiesUnavailable: 0,
		proxyBytes: 242_221_056,
		originalBytes: 6_358_709_120,
	},
	data: [EX_CLIP, EX_CLIP_RENDITION, EX_CLIP_MISSING],
	nextCursor: null,
};

const RELINK =
	"Relinking: proxies are saved under the original's name (C0040.MP4 -> C0040.mp4), so Premiere (Attach Proxies / Reconnect Full Resolution Media) and Resolve (Link Proxy Media, or Relink by file name) pair them by name; Avid imports the ALE (Name, Tape, Start/End source timecode, Source File) and relinks by Tape + timecode. Proxy files uploaded from the camera keep its timecode; Mux renditions start at 00:00:00:00, so relink those by file name (in Premiere untick Media Start) or stamp the timecode with ffmpeg -timecode (the CLI's kinema conform --timecode does).";

// ---------------------------------------------------------------------------

export const CONFORM_OPERATIONS = [
	{
		id: "conform.folder",
		method: "GET",
		path: "/folders/:folderId/conform",
		scope: "media:download",
		access: "path",
		summary: "Get a folder's conform map: proxies to download and what relinks them to the originals",
		description:
			`For offline editing: every raw clip in the folder and its subfolders (kind=cut or all for cuts) with a signed URL for its lightweight proxy, and what an NLE needs to conform back to the camera originals: original file name, reel and clip name, source start/end timecode, timecode rate and drop frame, fps, duration, resolution, codec, camera and the original's SHA-256 and verification result. Signed URLs last ${CONFORM_URL_TTL_SECONDS / 3600} hours; originals=true also signs the originals. The proxy is the uploaded proxy file, else a ready MP4 rendition of the review encode; clips with neither are missing (POST /conform/proxies asks Mux for renditions). format=csv or ale returns a file instead of JSON. Up to ${MAX_CONFORM_CLIPS} clips a page (nextCursor; for csv and ale the Kinema-Next-Cursor header). Read-only: makes no Mux requests beyond checking renditions already preparing. ` +
			RELINK,
		params: lazySchema(() => z.object({ folderId: z.string().min(1).describe("The folder's id.") })),
		query: conformFolderQuery,
		status: 200,
		response: conformMapSchema,
		alsoReturns: ["text/csv (format=csv)", "text/plain (format=ale, an Avid ALE file)"],
		events: [],
		examples: [
			{
				params: { folderId: EX_FOLDER.id },
				response: { status: 200, body: EX_MAP },
			},
			{
				title: "A folder you can't see (or that doesn't exist)",
				params: { folderId: "f_nope" },
				response: { status: 404, body: exError("not_found", "Folder not found.") },
			},
		],
	},
	{
		id: "conform.videos",
		method: "POST",
		path: "/conform",
		scope: "media:download",
		access: "filtered",
		summary: "Get the conform map for a selection of videos",
		description:
			"The same map as GET /folders/:folderId/conform for the videos you name (any kind, in your order), e.g. the clips a cut links to (GET /videos/:id/links) or a search's hits. Every id must exist and be visible to the key: a missing one is 404 naming it, one outside a constrained key's folders or kinds is 403 outside_key_constraints. Reads only; POST because the list can be long. " +
			RELINK,
		body: conformSelectionBody,
		status: 200,
		response: conformMapSchema,
		alsoReturns: ["text/csv (format=csv)", "text/plain (format=ale, an Avid ALE file)"],
		events: [],
		bodyRules: { videos: [{ field: "videoIds", action: "read a conform map" }] },
		errors: ["not_found", "outside_key_constraints"],
		examples: [
			{
				body: { videoIds: [EX_CLIP.videoId, EX_CLIP_RENDITION.videoId], originals: true },
				response: {
					status: 200,
					body: {
						...EX_MAP,
						folder: null,
						summary: { ...EX_MAP.summary, clips: 2, proxiesMissing: 0 },
						data: [
							{
								...EX_CLIP,
								original: {
									...EX_CLIP.original,
									url: `https://acct.r2.cloudflarestorage.com/kinema/raw/${EX_RAW.id}/source/C0040.MP4?X-Amz-Expires=21600&X-Amz-Signature=…`,
									expiresAt: EXPIRES,
								},
							},
							EX_CLIP_RENDITION,
						],
					},
				},
			},
			{
				title: "An id that doesn't exist",
				body: { videoIds: ["v_nope"] },
				response: { status: 404, body: exError("not_found", "Video not found: v_nope.") },
			},
		],
	},
	{
		id: "conform.prepare_proxies",
		method: "POST",
		path: "/conform/proxies",
		scope: "media:process",
		access: "filtered",
		summary: "Ask Mux for MP4 proxies of clips that have no proxy file",
		description: `For each raw clip (a folder's, recursively, or the videoIds) that is ready and has no proxy file and no rendition yet, asks Mux to add a static MP4 rendition of its review encode at resolution (720p default). Costs money: Mux bills preparing explicit resolutions per minute and stores each rendition monthly (highest is free to prepare but larger), so it needs media:process. Renditions take a minute or a few; they show in the conform map as preparing, then ready. Clips that already have a proxy come back as they are and cost nothing. At most ${MAX_PREPARE_PROXIES} clips are asked about per call; remaining counts the rest, so call again until it is 0. Folder ids and videoIds outside a constrained key's folders or kinds are 403.`,
		body: prepareProxiesBody,
		status: 200,
		response: prepareProxiesResultSchema,
		events: [],
		bodyRules: {
			folders: [{ field: "folderId", action: "prepare proxies" }],
			videos: [{ field: "videoIds", action: "prepare proxies" }],
		},
		errors: ["not_found", "outside_key_constraints"],
		examples: [
			{
				body: { folderId: EX_FOLDER.id, resolution: "720p" },
				response: {
					status: 200,
					body: {
						requested: 1,
						data: [
							{ videoId: EX_CLIP.videoId, proxy: { ...EX_CLIP.proxy, url: null, expiresAt: null } },
							{
								videoId: EX_CLIP_MISSING.videoId,
								proxy: {
									...EX_CLIP_MISSING.proxy,
									status: "preparing",
									source: "rendition",
									filename: "C0042.mp4",
									detail: null,
								},
							},
						],
						remaining: 0,
					},
				},
			},
		],
	},
] as const satisfies readonly Operation[];
