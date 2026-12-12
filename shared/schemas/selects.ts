// Selects, stringouts and collections: the zod schemas (entities, bodies,
// queries and path params) and the limits and enums they use. The Worker
// validates with them; the web app and the CLI type against them.
// - A select is a named range of one video (a subclip), mostly on raw clips.
// - A stringout is an ordered list of selects from any videos, exportable as
//   OTIO, CMX3600 EDL or CSV for an NLE.
// - A collection is a saved group of videos: manual (a list of ids) or smart
//   (a stored GET /videos query, evaluated live).
// Registry entries and examples: shared/operations/selects.ts.
import { z } from "zod";
import {
	commentAuthorSchema,
	epochMs,
	folderRefSchema,
	id,
	timecodeString,
	VIDEO_KINDS,
	videoSummarySchema,
} from "../contract.ts";
import { lazySchema } from "../lazy.ts";
import { epochMsParam, expandParam, idListParam, pageQuery } from "../query.ts";
import { TIMECODE_FORMS } from "../timecode.ts";

// ---------------------------------------------------------------------------
// Limits and enums

/** Label colours; they map onto OTIO marker colours and NLE clip colours. */
export const SELECT_COLORS = ["red", "orange", "yellow", "green", "cyan", "blue", "purple", "pink"] as const;
export type SelectColor = (typeof SELECT_COLORS)[number];

export const MAX_SELECT_TAGS = 30;
export const MAX_BULK_SELECTS = 200;
export const MAX_STRINGOUT_ITEMS = 500;
export const MAX_COLLECTION_VIDEOS = 1000;

export const SELECT_SORTS = ["-created", "created", "time", "name"] as const;
export const SELECT_EXPANDS = ["video", "folder"] as const;
export type SelectExpand = (typeof SELECT_EXPANDS)[number];
export const STRINGOUT_SORTS = ["-updated", "updated", "-created", "created", "name"] as const;
export const COLLECTION_SORTS = STRINGOUT_SORTS;
export const TIMELINE_FORMATS = ["otio", "edl", "csv"] as const;
export type TimelineFormat = (typeof TIMELINE_FORMATS)[number];
/** The frame rate used when neither the video nor the request gives one. */
export const DEFAULT_TIMELINE_RATE = 24;

/** GET /videos query parameters a smart collection may not store: paging belongs to each call. */
export const SMART_FILTER_EXCLUDED_KEYS = ["limit", "cursor", "expand"] as const;

// ---------------------------------------------------------------------------
// Entities

const etag = lazySchema(() =>
	z.string().describe("Opaque version tag (the updatedAt); send it in If-Match to make a write conditional."),
);
const createdBy = lazySchema(() =>
	commentAuthorSchema.describe(
		"Who made it; via names the API key when an agent made it (null for people in the app).",
	),
);

export const selectSchema = lazySchema(() =>
	z
		.object({
			id,
			videoId: id.describe("The video (one version or variant of a cut, or a raw clip) the range is on."),
			stackId: id,
			folderId: id.describe("The video's folder."),
			videoKind: z.enum(VIDEO_KINDS).describe("cut or raw: the kind of the video it is on."),
			start: z.number().describe("Start, seconds from the start of the video."),
			end: z.number().describe("End, seconds from the start of the video; after start."),
			durationSeconds: z.number().describe("end - start."),
			startTimecode: z
				.string()
				.describe("start as HH:MM:SS:FF (or HH:MM:SS.mmm without a known frame rate), from 00:00:00:00."),
			endTimecode: z.string(),
			name: z.string(),
			note: z.string().nullable(),
			tags: z.array(z.string()).describe("Free-form labels, unique ignoring case."),
			color: z.enum(SELECT_COLORS).nullable().describe("Label colour, or null."),
			createdBy,
			createdAt: epochMs,
			updatedAt: epochMs,
			etag,
		})
		.meta({ id: "Select" }),
);
export type Select = z.infer<typeof selectSchema>;

export const selectExpandedSchema = lazySchema(() =>
	selectSchema
		.extend({
			video: videoSummarySchema.optional().describe("expand=video."),
			folder: folderRefSchema.optional().describe("expand=folder: the video's folder and its path."),
		})
		.meta({ id: "SelectExpanded" }),
);
export type SelectExpanded = z.infer<typeof selectExpandedSchema>;

export const stringoutItemSchema = lazySchema(() =>
	z
		.object({
			position: z
				.number()
				.int()
				.describe("0-based place in the whole stringout (hidden items count too), for POST items at=."),
			selectId: id,
			note: z
				.string()
				.nullable()
				.describe("A note for this place in the stringout (not the select's own note)."),
			select: selectSchema,
		})
		.meta({ id: "StringoutItem" }),
);
export type StringoutItem = z.infer<typeof stringoutItemSchema>;

export const stringoutSchema = lazySchema(() =>
	z
		.object({
			id,
			name: z.string(),
			description: z.string().nullable(),
			folderId: id.nullable().describe("The folder it is filed in; null at team level."),
			items: z
				.array(stringoutItemSchema)
				.optional()
				.describe("In order. Always on a single stringout; on lists only with expand=items."),
			itemCount: z.number().int().describe("Every item, including ones you can't see."),
			hiddenItemCount: z
				.number()
				.int()
				.describe("Items on videos outside your key's folders or kinds; left out of items and exports."),
			missingItemCount: z
				.number()
				.int()
				.describe("Items whose select or video was deleted; left out of items and exports."),
			durationSeconds: z.number().describe("Total length of the items you can see."),
			createdBy,
			createdAt: epochMs,
			updatedAt: epochMs,
			etag,
		})
		.meta({ id: "Stringout" }),
);
export type Stringout = z.infer<typeof stringoutSchema>;

/** A stored GET /videos query: parameter name -> value. */
export const smartFilterSchema = lazySchema(() =>
	z
		.record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
		.describe(
			'GET /videos query parameters (folder, ancestor, kind, media, status, workflowStatus, field, value, q, linkedTo, updatedAfter, latestOnly, stack, ids, sort), e.g. { "ancestor": "f_launch", "kind": "raw" }. Not limit, cursor or expand.',
		),
);
export type SmartFilter = z.infer<typeof smartFilterSchema>;

export const COLLECTION_KINDS = ["manual", "smart"] as const;

export const collectionSchema = lazySchema(() =>
	z
		.object({
			id,
			kind: z
				.enum(COLLECTION_KINDS)
				.describe("manual (a list of videos) or smart (a saved GET /videos query)."),
			name: z.string(),
			description: z.string().nullable(),
			folderId: id.nullable().describe("The folder it is filed in; null at team level."),
			filter: smartFilterSchema.nullable().describe("Smart collections: the stored query. null for manual."),
			videoIds: z
				.array(id)
				.nullable()
				.describe("Manual collections: the videos you can see, in the order added. null for smart."),
			videoCount: z
				.number()
				.int()
				.nullable()
				.describe("Manual: how many videos you can see. Smart: null (evaluated live)."),
			hiddenVideoCount: z
				.number()
				.int()
				.describe("Manual: videos outside your key's folders or kinds (or deleted). Smart: 0."),
			createdBy,
			createdAt: epochMs,
			updatedAt: epochMs,
			etag,
		})
		.meta({ id: "Collection" }),
);
export type Collection = z.infer<typeof collectionSchema>;

export const selectDeleteResultSchema = lazySchema(() =>
	z
		.object({
			id,
			dryRun: z.boolean().describe("true: nothing was deleted; this is what would be."),
			deleted: z.boolean(),
			stringoutIds: z.array(id).describe("Stringouts that lose items (the ones you can see)."),
			removesItems: z.number().int().describe("Stringout items removed with it, in every stringout."),
		})
		.meta({ id: "SelectDeleteResult" }),
);
export type SelectDeleteResult = z.infer<typeof selectDeleteResultSchema>;

export const containerDeleteResultSchema = lazySchema(() =>
	z
		.object({
			id,
			dryRun: z.boolean().describe("true: nothing was deleted; this is what would be."),
			deleted: z.boolean(),
			removesItems: z
				.number()
				.int()
				.describe("Stringout items or collection memberships removed; selects and videos are kept."),
		})
		.meta({ id: "ContainerDeleteResult" }),
);
export type ContainerDeleteResult = z.infer<typeof containerDeleteResultSchema>;

export const bulkSelectsResultSchema = lazySchema(() =>
	z
		.object({ dryRun: z.boolean(), created: z.array(selectSchema).describe("In the order given.") })
		.meta({ id: "BulkSelectsResult" }),
);
export type BulkSelectsResult = z.infer<typeof bulkSelectsResultSchema>;

/** The OTIO document (format=otio), loosely: Timeline.1 > Stack.1 > Track.1 > Clip.2. */
export const otioTimelineSchema = lazySchema(() =>
	z
		.object({
			OTIO_SCHEMA: z.literal("Timeline.1"),
			name: z.string(),
			global_start_time: z.unknown(),
			tracks: z.object({ OTIO_SCHEMA: z.literal("Stack.1"), children: z.array(z.unknown()) }).loose(),
			metadata: z.record(z.string(), z.unknown()),
		})
		.loose()
		.meta({ id: "OtioTimeline" }),
);

// ---------------------------------------------------------------------------
// Bodies

const timeInput = lazySchema(() =>
	z
		.union([z.number().min(0), timecodeString])
		.describe(`Seconds from the start of the video (a number), or a timecode string: ${TIMECODE_FORMS}.`),
);
const selectName = lazySchema(() => z.string().trim().min(1).max(200));
const note = lazySchema(() => z.string().trim().max(5000).nullable());
const tags = lazySchema(() =>
	z
		.array(z.string().trim().min(1).max(50))
		.max(MAX_SELECT_TAGS)
		.describe(
			`Up to ${MAX_SELECT_TAGS} labels of 1 to 50 characters; duplicates (ignoring case) are dropped.`,
		),
);
const color = lazySchema(() => z.enum(SELECT_COLORS).nullable());

export const createSelectBody = lazySchema(() =>
	z.object({
		videoId: id.min(1).describe("The video the range is on (one version or variant, or a raw clip)."),
		start: timeInput,
		end: timeInput.describe("Seconds or a timecode; must be after start and within the video's duration."),
		name: selectName
			.optional()
			.describe('1 to 200 characters. Default: the video title and start timecode, "A001_C014 00:00:12:12".'),
		note: note.optional().describe("Up to 5000 characters."),
		tags: tags.optional(),
		color: color.optional().describe(`${SELECT_COLORS.join(", ")} or null.`),
	}),
);
export type CreateSelectBody = z.output<typeof createSelectBody>;

export const updateSelectBody = lazySchema(() =>
	z.object({
		start: timeInput.optional(),
		end: timeInput.optional(),
		name: selectName.optional().describe("New name."),
		note: note.optional().describe("New note; null clears it."),
		tags: tags.optional().describe("Replaces every tag; [] clears them."),
		color: color.optional().describe("New colour; null clears it."),
	}),
);

export const bulkSelectsBody = lazySchema(() =>
	z.object({
		create: z
			.array(createSelectBody)
			.min(1)
			.max(MAX_BULK_SELECTS)
			.describe(`1 to ${MAX_BULK_SELECTS} POST /selects bodies, created in order, all or nothing.`),
	}),
);

const stringoutName = lazySchema(() => z.string().trim().min(1).max(200));
const description = lazySchema(() => z.string().trim().max(5000).nullable());
const itemInput = lazySchema(() =>
	z.object({
		selectId: id.min(1),
		note: z
			.string()
			.trim()
			.max(1000)
			.nullable()
			.optional()
			.describe("A note for this place in the stringout."),
	}),
);
const itemList = lazySchema(() => z.array(itemInput).max(MAX_STRINGOUT_ITEMS));

export const createStringoutBody = lazySchema(() =>
	z.object({
		name: stringoutName.describe("1 to 200 characters."),
		description: description.optional(),
		folderId: id
			.min(1)
			.nullable()
			.optional()
			.describe(
				"File it in this folder; null or omitted for team level (folder-limited keys must give one).",
			),
		items: itemList
			.optional()
			.describe(`Selects in order, up to ${MAX_STRINGOUT_ITEMS}; the same select may repeat.`),
	}),
);

export const updateStringoutBody = lazySchema(() =>
	z.object({
		name: stringoutName.optional(),
		description: description.optional(),
		folderId: id.min(1).nullable().optional().describe("Move it to this folder; null for team level."),
	}),
);

export const setStringoutItemsBody = lazySchema(() =>
	z.object({
		items: itemList.describe(`The complete new order, up to ${MAX_STRINGOUT_ITEMS} items; [] empties it.`),
	}),
);

export const addStringoutItemsBody = lazySchema(() =>
	z.object({
		items: itemList.min(1).describe("Items to add, in order."),
		at: z
			.number()
			.int()
			.min(0)
			.optional()
			.describe("Insert before this position (0 = the start). Omit to append at the end."),
	}),
);

const collectionName = lazySchema(() => z.string().trim().min(1).max(200));
const collectionCommon = {
	name: lazySchema(() => collectionName.describe("1 to 200 characters.")),
	description: lazySchema(() => description.optional()),
	folderId: lazySchema(() =>
		id
			.min(1)
			.nullable()
			.optional()
			.describe(
				"File it in this folder; null or omitted for team level (folder-limited keys must give one).",
			),
	),
};

export const createCollectionBody = lazySchema(() =>
	z.discriminatedUnion("kind", [
		z.object({
			kind: z.literal("manual"),
			...collectionCommon,
			videoIds: z
				.array(id.min(1))
				.max(MAX_COLLECTION_VIDEOS)
				.optional()
				.describe(`Videos to start with, up to ${MAX_COLLECTION_VIDEOS}.`),
		}),
		z.object({
			kind: z.literal("smart"),
			...collectionCommon,
			filter: smartFilterSchema,
		}),
	]),
);

export const updateCollectionBody = lazySchema(() =>
	z.object({
		name: collectionName.optional(),
		description: description.optional(),
		folderId: id.min(1).nullable().optional().describe("Move it to this folder; null for team level."),
		filter: smartFilterSchema.optional().describe("Smart collections only: replaces the stored query."),
	}),
);

export const collectionVideosBody = lazySchema(() =>
	z
		.object({
			add: z
				.array(id.min(1))
				.max(MAX_COLLECTION_VIDEOS)
				.optional()
				.describe("Videos to add at the end; ones already in it stay where they are."),
			remove: z.array(id.min(1)).max(MAX_COLLECTION_VIDEOS).optional().describe("Videos to take out."),
		})
		.refine((b) => (b.add?.length ?? 0) + (b.remove?.length ?? 0) > 0, {
			message: "Give at least one of add or remove.",
		}),
);

// ---------------------------------------------------------------------------
// Queries and params

export const selectParams = lazySchema(() =>
	z.object({ selectId: z.string().min(1).describe("The select's id.") }),
);
export const stringoutParams = lazySchema(() =>
	z.object({ stringoutId: z.string().min(1).describe("The stringout's id.") }),
);
export const collectionParams = lazySchema(() =>
	z.object({ collectionId: z.string().min(1).describe("The collection's id.") }),
);

const folderFilters = {
	folder: lazySchema(() =>
		z.string().min(1).optional().describe("Only those filed directly in this folder."),
	),
	ancestor: lazySchema(() =>
		z.string().min(1).optional().describe("Only those filed in this folder or anywhere below it."),
	),
	q: lazySchema(() =>
		z
			.string()
			.trim()
			.min(1)
			.max(200)
			.optional()
			.describe("Name or description contains this, ignoring case."),
	),
	createdBy: lazySchema(() =>
		z.string().min(1).optional().describe("Only those made by this user id, or me."),
	),
};

export const listSelectsQuery = lazySchema(() =>
	z.object({
		video: z.string().min(1).optional().describe("Only selects on this video (one version or variant)."),
		stack: z
			.string()
			.min(1)
			.optional()
			.describe("Only selects on any version or variant of this stack (a stackId, or any video id in it)."),
		folder: z.string().min(1).optional().describe("Only selects on videos directly in this folder."),
		ancestor: z
			.string()
			.min(1)
			.optional()
			.describe("Only selects on videos in this folder or anywhere below it."),
		tag: z
			.string()
			.max(500)
			.optional()
			.describe("Comma-separated tags: selects with any of them, ignoring case."),
		q: z
			.string()
			.trim()
			.min(1)
			.max(200)
			.optional()
			.describe("Name, note or a tag contains this, ignoring case."),
		createdBy: z.string().min(1).optional().describe("Only selects made by this user id, or me."),
		kind: z.enum(VIDEO_KINDS).optional().describe("Only selects on cuts, or on raw clips."),
		color: z.enum(SELECT_COLORS).optional().describe("Only selects with this label colour."),
		ids: idListParam("Get these selects in one call; missing or hidden ids are left out"),
		updatedAfter: epochMsParam
			.optional()
			.describe("Only selects changed after this time, epoch milliseconds."),
		sort: z
			.enum(SELECT_SORTS)
			.default("-created")
			.describe(
				"-created (newest first, default), created, time (by video, then start: playback order) or name.",
			),
		expand: expandParam(SELECT_EXPANDS).describe(
			"Comma-separated: video (a VideoSummary), folder (the video's folder with its path).",
		),
		...pageQuery,
	}),
);

export const selectExpandQuery = lazySchema(() =>
	z.object({
		expand: expandParam(SELECT_EXPANDS).describe(
			"Comma-separated: video (a VideoSummary), folder (the video's folder with its path).",
		),
	}),
);

export const listStringoutsQuery = lazySchema(() =>
	z.object({
		...folderFilters,
		sort: z
			.enum(STRINGOUT_SORTS)
			.default("-updated")
			.describe("-updated (default), updated, -created, created or name."),
		expand: expandParam(["items"]).describe("items: inline every item with its select."),
		...pageQuery,
	}),
);

export const timelineQuery = lazySchema(() =>
	z.object({
		format: z
			.enum(TIMELINE_FORMATS)
			.default("otio")
			.describe("otio (OpenTimelineIO JSON, default), edl (CMX3600 text) or csv."),
		rate: z.coerce
			.number()
			.positive()
			.max(240)
			.optional()
			.describe(
				"Frames per second for the timeline (EDL record and source timecodes, CSV timecodes, the OTIO record side) and for clips whose video has no known frame rate. Default: the most common frame rate among the items' videos, else 24.",
			),
		startTimecode: timecodeString
			.optional()
			.describe(
				"Record start of the first item: HH:MM:SS:FF at the timeline rate (HH:MM:SS;FF at 29.97 or 59.94 makes every timecode drop frame), or any other timecode form. Default 01:00:00:00.",
			),
	}),
);

export const listCollectionsQuery = lazySchema(() =>
	z.object({
		...folderFilters,
		kind: z.enum(COLLECTION_KINDS).optional().describe("manual or smart."),
		sort: z
			.enum(COLLECTION_SORTS)
			.default("-updated")
			.describe("-updated (default), updated, -created, created or name."),
		...pageQuery,
	}),
);

export const collectionVideosQuery = lazySchema(() => z.object({ ...pageQuery }));
