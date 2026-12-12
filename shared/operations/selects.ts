// Selects, stringouts and collections: the registry entries and their
// examples. The schemas, limits and enums are in shared/schemas/selects.ts.
// Handlers: apps/worker/api/selects.ts, apps/worker/api/stringouts.ts and
// apps/worker/api/collections.ts; exports: apps/worker/api/selects-export.ts.
import { z } from "zod";
import { listOf, videoSchema } from "../contract.ts";
import { lazySchema } from "../lazy.ts";
import type { Operation } from "../operations.ts";
import { dryRunQuery } from "../query.ts";
import {
	addStringoutItemsBody,
	bulkSelectsBody,
	bulkSelectsResultSchema,
	type Collection,
	collectionParams,
	collectionSchema,
	collectionVideosBody,
	collectionVideosQuery,
	containerDeleteResultSchema,
	createCollectionBody,
	createSelectBody,
	createStringoutBody,
	listCollectionsQuery,
	listSelectsQuery,
	listStringoutsQuery,
	MAX_BULK_SELECTS,
	MAX_COLLECTION_VIDEOS,
	MAX_STRINGOUT_ITEMS,
	otioTimelineSchema,
	SELECT_EXPANDS,
	type Select,
	type Stringout,
	selectDeleteResultSchema,
	selectExpandedSchema,
	selectExpandQuery,
	selectParams,
	selectSchema,
	setStringoutItemsBody,
	stringoutParams,
	stringoutSchema,
	timelineQuery,
	updateCollectionBody,
	updateSelectBody,
	updateStringoutBody,
} from "../schemas/selects.ts";
import { formatFullTimecode, TIMECODE_FORMS } from "../timecode.ts";
import {
	EX_FOLDER,
	EX_RAW,
	EX_SUBFOLDER,
	EX_USER_SUMMARY,
	EX_VIDEO,
	exError,
	summary,
	T0,
} from "./examples.ts";

// ---------------------------------------------------------------------------
// Examples

const at = (ms: number) => ({ createdAt: ms, updatedAt: ms, etag: String(ms) });
const EX_AGENT_AUTHOR = { ...EX_USER_SUMMARY, via: { keyId: "k_agent", keyName: "Edit agent" } };
const range = (start: number, end: number, frameRate: number | null) => ({
	start,
	end,
	durationSeconds: end - start,
	startTimecode: formatFullTimecode(start, frameRate),
	endTimecode: formatFullTimecode(end, frameRate),
});

export const EX_SELECT: Select = {
	id: "s_hero_line",
	videoId: EX_RAW.id,
	stackId: EX_RAW.stackId,
	folderId: EX_RAW.folderId,
	videoKind: "raw",
	...range(12.5, 18.25, EX_RAW.frameRate),
	name: "We built it for editors",
	note: "Best read of the line; slight bump at the end.",
	tags: ["interview", "hero"],
	color: "green",
	createdBy: EX_AGENT_AUTHOR,
	...at(T0 - 240_000),
};
const EX_SELECT_B: Select = {
	...EX_SELECT,
	id: "s_wide_reveal",
	videoId: "v_raw_a002",
	stackId: "v_raw_a002",
	...range(41, 45.5, EX_RAW.frameRate),
	name: "Wide reveal of the studio",
	note: null,
	tags: ["broll"],
	color: "blue",
	...at(T0 - 200_000),
};
const EX_SELECT_CUT: Select = {
	...EX_SELECT,
	id: "s_title_card",
	videoId: EX_VIDEO.id,
	stackId: EX_VIDEO.stackId,
	folderId: EX_VIDEO.folderId,
	videoKind: "cut",
	...range(88, 92.4, EX_VIDEO.frameRate),
	name: "Title card",
	tags: [],
	color: null,
	createdBy: { ...EX_USER_SUMMARY, via: null },
};

const EX_STRINGOUT: Stringout = {
	id: "so_launch_pulls",
	name: "Launch: interview pulls",
	description: "Hero lines and b-roll for the 30 s cut.",
	folderId: EX_FOLDER.id,
	items: [
		{ position: 0, selectId: EX_SELECT_B.id, note: "Open on the wide", select: EX_SELECT_B },
		{ position: 1, selectId: EX_SELECT.id, note: null, select: EX_SELECT },
	],
	itemCount: 2,
	hiddenItemCount: 0,
	missingItemCount: 0,
	durationSeconds: EX_SELECT.durationSeconds + EX_SELECT_B.durationSeconds,
	createdBy: EX_AGENT_AUTHOR,
	...at(T0 - 100_000),
};
const { items: _items, ...EX_STRINGOUT_NO_ITEMS } = EX_STRINGOUT;

const EX_MANUAL: Collection = {
	id: "col_hero_takes",
	kind: "manual",
	name: "Hero takes",
	description: null,
	folderId: EX_FOLDER.id,
	filter: null,
	videoIds: [EX_RAW.id, "v_raw_a002"],
	videoCount: 2,
	hiddenVideoCount: 0,
	createdBy: { ...EX_USER_SUMMARY, via: null },
	...at(T0 - 50_000),
};
const EX_SMART: Collection = {
	id: "col_day1_raw",
	kind: "smart",
	name: "Day 1 footage awaiting review",
	description: "Every raw clip under Day 1 that is still in review.",
	folderId: EX_FOLDER.id,
	filter: { ancestor: EX_SUBFOLDER.id, kind: "raw", workflowStatus: "review" },
	videoIds: null,
	videoCount: null,
	hiddenVideoCount: 0,
	createdBy: EX_AGENT_AUTHOR,
	...at(T0 - 40_000),
};

const rational = (value: number, rate: number) => ({ OTIO_SCHEMA: "RationalTime.1", rate, value });
const EX_OTIO = {
	OTIO_SCHEMA: "Timeline.1",
	name: EX_STRINGOUT.name,
	global_start_time: rational(86_400, 24),
	metadata: { kinema: { stringoutId: EX_STRINGOUT.id, rate: 24, hiddenItemCount: 0, missingItemCount: 0 } },
	tracks: {
		OTIO_SCHEMA: "Stack.1",
		name: "tracks",
		source_range: null,
		effects: [],
		markers: [],
		enabled: true,
		metadata: {},
		children: [
			{
				OTIO_SCHEMA: "Track.1",
				name: "V1",
				kind: "Video",
				source_range: null,
				effects: [],
				markers: [],
				enabled: true,
				metadata: {},
				children: [
					{
						OTIO_SCHEMA: "Clip.2",
						name: EX_SELECT_B.name,
						source_range: {
							OTIO_SCHEMA: "TimeRange.1",
							start_time: rational(984, 24),
							duration: rational(108, 24),
						},
						media_references: {
							DEFAULT_MEDIA: {
								OTIO_SCHEMA: "ExternalReference.1",
								name: "A002_C003.mov",
								target_url: "A002_C003.mov",
								available_range: null,
								metadata: {},
							},
						},
						active_media_reference_key: "DEFAULT_MEDIA",
						effects: [],
						markers: [],
						enabled: true,
						metadata: { kinema: { selectId: EX_SELECT_B.id, videoId: EX_SELECT_B.videoId } },
					},
				],
			},
		],
	},
};

// ---------------------------------------------------------------------------
// Operations

const selectResponse = lazySchema(() => z.object({ select: selectSchema }));
const selectExpandedResponse = lazySchema(() => z.object({ select: selectExpandedSchema }));
const stringoutResponse = lazySchema(() => z.object({ stringout: stringoutSchema }));
const collectionResponse = lazySchema(() => z.object({ collection: collectionSchema }));

const TIME_RULE = `start and end are seconds from the start of the video, or timecodes (${TIMECODE_FORMS}); 0 <= start < end <= the video's duration (checked once the duration is known; 400 invalid_body otherwise).`;

export const SELECT_OPERATIONS = [
	{
		id: "selects.list",
		method: "GET",
		path: "/selects",
		scope: "selects:read",
		access: "filtered",
		summary: "List selects across the team, filtered and paged",
		description:
			"Every select (named range of a video) you can see, team-wide, as { data, nextCursor }. Narrow by video, stack (every version and variant of a cut), folder (direct) or ancestor (a whole subtree) of the video, tag (any of a comma list), q (name, note or tag contains), createdBy (an id or me), kind (cut or raw), color, ids (up to 100) and updatedAfter. " +
			"sort=time gives playback order (by video, then start); expand=video inlines a VideoSummary, expand=folder the folder path. " +
			"Use it to gather material for a stringout (tag=hero&ancestor=<folder>) or to see what an agent marked (createdBy=me). A folder- or kind-limited key only sees selects on videos it can see, whatever the filters name.",
		query: listSelectsQuery,
		status: 200,
		response: lazySchema(() => listOf(selectExpandedSchema)),
		expand: SELECT_EXPANDS,
		events: [],
		errors: ["invalid_query", "invalid_cursor", "invalid_expand"],
		examples: [
			{
				title: "Hero selects under a folder, with their videos",
				query: { ancestor: EX_FOLDER.id, tag: "hero", expand: "video", limit: 20 },
				response: {
					status: 200,
					body: { data: [{ ...EX_SELECT, video: summary(EX_RAW) }], nextCursor: null },
				},
			},
			{
				title: "One clip's selects in playback order",
				query: { video: EX_RAW.id, sort: "time" },
				response: { status: 200, body: { data: [EX_SELECT], nextCursor: null } },
			},
		],
	},
	{
		id: "selects.create",
		method: "POST",
		path: "/selects",
		scope: "selects:write",
		access: "filtered",
		minRole: "member",
		summary: "Mark a select: a named range of a video",
		description:
			`Creates a select on one video (videoId: a raw clip, or one version or variant of a cut). ${TIME_RULE} ` +
			"name defaults to the video title and start timecode; tags are free-form labels; color is a label colour that exports carry. Selects made with an API key carry createdBy.via (the key). " +
			"To mark many ranges at once (an agent going through a transcript) use POST /selects/bulk; to put selects in order for an edit, POST /stringouts.",
		body: createSelectBody,
		status: 201,
		response: selectResponse,
		events: ["select.created"],
		bodyRules: { videos: [{ field: "videoId", action: "mark a select on a video" }] },
		errors: ["invalid_body", "invalid_timecode", "not_found", "outside_key_constraints"],
		examples: [
			{
				title: "A select from a transcript hit",
				body: {
					videoId: EX_RAW.id,
					start: 12.5,
					end: 18.25,
					name: EX_SELECT.name,
					note: EX_SELECT.note,
					tags: EX_SELECT.tags,
					color: "green",
				},
				response: { status: 201, body: { select: EX_SELECT } },
			},
			{
				title: "With timecodes",
				body: { videoId: EX_RAW.id, start: "00:00:41:00", end: "00:00:45.500", tags: ["broll"] },
				response: {
					status: 201,
					body: {
						select: {
							...EX_SELECT_B,
							videoId: EX_RAW.id,
							stackId: EX_RAW.stackId,
							name: "A001_C014 00:00:41:00",
						},
					},
				},
			},
			{
				title: "Past the end of the video",
				body: { videoId: EX_VIDEO.id, start: 90, end: 120 },
				response: {
					status: 400,
					body: exError(
						"invalid_body",
						"end (120) is past the end of the video (92.4 seconds).",
						"Keep 0 <= start < end <= durationSeconds.",
					),
				},
			},
		],
	},
	{
		id: "selects.bulk",
		method: "POST",
		path: "/selects/bulk",
		scope: "selects:write",
		access: "filtered",
		minRole: "member",
		summary: "Mark many selects at once",
		description:
			`Creates up to ${MAX_BULK_SELECTS} selects (each a POST /selects body) on any videos, all or nothing: every item is checked first (a missing video is 404 naming the item, a bad range 400), then all are written in one transaction, in order. ` +
			"?dryRun=true checks everything and returns the selects that would be created (ids are not final). Each select emits its own select.created. " +
			"Use it when an agent tags many takes at once, e.g. every transcript hit for a phrase; prefer it to POST /batch for selects.",
		query: lazySchema(() => z.object(dryRunQuery)),
		body: bulkSelectsBody,
		status: 200,
		response: bulkSelectsResultSchema,
		events: ["select.created"],
		bodyRules: { videos: [{ field: "create.*.videoId", action: "mark a select on a video" }] },
		dryRun: true,
		errors: ["invalid_body", "invalid_timecode", "not_found", "outside_key_constraints"],
		examples: [
			{
				title: "Two takes tagged at once",
				body: {
					create: [
						{ videoId: EX_RAW.id, start: 12.5, end: 18.25, name: EX_SELECT.name, tags: ["hero"] },
						{ videoId: EX_SELECT_B.videoId, start: 41, end: 45.5, name: EX_SELECT_B.name, tags: ["broll"] },
					],
				},
				response: { status: 200, body: { dryRun: false, created: [EX_SELECT, EX_SELECT_B] } },
			},
			{
				title: "One unknown video fails the whole request",
				body: { create: [{ videoId: "v_missing", start: 0, end: 2 }] },
				response: { status: 404, body: exError("not_found", "create.0: Video v_missing not found.") },
			},
		],
	},
	{
		id: "selects.get",
		method: "GET",
		path: "/selects/:selectId",
		scope: "selects:read",
		access: "path",
		summary: "Get one select",
		description:
			"One select as { select }, with an ETag header (also etag) for a conditional PATCH or DELETE. expand=video inlines a VideoSummary, expand=folder the video's folder and path. 404 when it doesn't exist or its video is outside the key's folders or kinds.",
		params: selectParams,
		query: selectExpandQuery,
		status: 200,
		response: selectExpandedResponse,
		expand: SELECT_EXPANDS,
		events: [],
		errors: ["not_found", "invalid_expand"],
		examples: [
			{
				params: { selectId: EX_SELECT.id },
				query: { expand: "video,folder" },
				response: {
					status: 200,
					body: {
						select: {
							...EX_SELECT,
							video: summary(EX_RAW),
							folder: {
								id: EX_SUBFOLDER.id,
								name: EX_SUBFOLDER.name,
								path: [
									{ id: EX_FOLDER.id, name: EX_FOLDER.name },
									{ id: EX_SUBFOLDER.id, name: EX_SUBFOLDER.name },
								],
							},
						},
					},
				},
			},
		],
	},
	{
		id: "selects.update",
		method: "PATCH",
		path: "/selects/:selectId",
		scope: "selects:write",
		access: "path",
		minRole: "member",
		summary: "Change a select's range, name, note, tags or colour",
		description:
			`Changes only the fields sent; tags replaces the whole list. ${TIME_RULE} The new range is checked together with the unchanged end. ` +
			"Send If-Match with the etag to avoid overwriting someone else's change (412 when stale). ?dryRun=true validates and returns the select as it would be, writing nothing. A PATCH that changes nothing writes and emits nothing. Stringouts that use the select follow the change.",
		params: selectParams,
		query: lazySchema(() =>
			z.object({
				dryRun: dryRunQuery.dryRun.describe("true: change nothing and return the select as it would be."),
			}),
		),
		body: updateSelectBody,
		status: 200,
		response: selectResponse,
		events: ["select.updated"],
		ifMatch: true,
		dryRun: true,
		errors: ["invalid_body", "invalid_timecode", "precondition_failed", "not_found"],
		examples: [
			{
				title: "Trim the out point and retag",
				params: { selectId: EX_SELECT.id },
				headers: { "If-Match": EX_SELECT.etag },
				body: { end: 17.5, tags: ["interview", "hero", "approved"] },
				response: {
					status: 200,
					body: {
						select: {
							...EX_SELECT,
							...range(12.5, 17.5, EX_RAW.frameRate),
							tags: ["interview", "hero", "approved"],
							...at(T0),
						},
					},
				},
			},
			{
				title: "Stale If-Match",
				params: { selectId: EX_SELECT.id },
				headers: { "If-Match": String(T0 - 900_000) },
				body: { name: "Hero line" },
				response: {
					status: 412,
					body: exError("precondition_failed", "The resource changed since you read it."),
				},
			},
		],
	},
	{
		id: "selects.delete",
		method: "DELETE",
		path: "/selects/:selectId",
		scope: "selects:delete",
		access: "path",
		minRole: "member",
		summary: "Delete a select (and its places in stringouts)",
		description:
			"Deletes the select and removes it from every stringout that uses it (those emit stringout.updated). The video is untouched. ?dryRun=true deletes nothing and lists the stringouts that would lose items. If-Match is honoured here too (412 when stale).",
		params: selectParams,
		query: lazySchema(() => z.object(dryRunQuery)),
		status: 200,
		response: selectDeleteResultSchema,
		events: ["select.deleted", "stringout.updated"],
		dryRun: true,
		errors: ["not_found", "precondition_failed"],
		examples: [
			{
				title: "Dry run",
				params: { selectId: EX_SELECT.id },
				query: { dryRun: true },
				response: {
					status: 200,
					body: {
						id: EX_SELECT.id,
						dryRun: true,
						deleted: false,
						stringoutIds: [EX_STRINGOUT.id],
						removesItems: 1,
					},
				},
			},
		],
	},
	{
		id: "stringouts.list",
		method: "GET",
		path: "/stringouts",
		scope: "selects:read",
		access: "filtered",
		summary: "List stringouts",
		description:
			"Stringouts (ordered lists of selects) you can see, as { data, nextCursor }, most recently changed first. Filter by folder (filed directly in it), ancestor (in it or below), q (name or description) and createdBy. Items are left out unless expand=items. A folder-limited key sees only stringouts filed inside its folders; team-level ones need a key without a folder limit.",
		query: listStringoutsQuery,
		status: 200,
		response: lazySchema(() => listOf(stringoutSchema)),
		expand: ["items"],
		events: [],
		errors: ["invalid_query", "invalid_cursor", "invalid_expand"],
		examples: [
			{
				query: { ancestor: EX_FOLDER.id },
				response: { status: 200, body: { data: [EX_STRINGOUT_NO_ITEMS], nextCursor: null } },
			},
		],
	},
	{
		id: "stringouts.create",
		method: "POST",
		path: "/stringouts",
		scope: "selects:write",
		access: "filtered",
		minRole: "member",
		summary: "Create a stringout from selects in order",
		description:
			`Creates a stringout: an ordered list of selects from any videos (up to ${MAX_STRINGOUT_ITEMS} items; the same select may repeat, each place with its own note). folderId files it in a folder (team level when omitted; a folder-limited key must give one of its folders). ` +
			"Every selectId must exist and be visible to the key (404 not_found or 403 outside_key_constraints). Then export it with GET /stringouts/:id/timeline?format=otio|edl|csv, reorder with PUT /stringouts/:id/items, or append with POST /stringouts/:id/items.",
		body: createStringoutBody,
		status: 201,
		response: stringoutResponse,
		events: ["stringout.created"],
		bodyRules: { folders: [{ field: "folderId", absentIsTopLevel: true, action: "create a stringout" }] },
		errors: ["invalid_body", "invalid_folder", "not_found", "outside_key_constraints"],
		examples: [
			{
				body: {
					name: EX_STRINGOUT.name,
					description: EX_STRINGOUT.description,
					folderId: EX_FOLDER.id,
					items: [{ selectId: EX_SELECT_B.id, note: "Open on the wide" }, { selectId: EX_SELECT.id }],
				},
				response: { status: 201, body: { stringout: EX_STRINGOUT } },
			},
		],
	},
	{
		id: "stringouts.get",
		method: "GET",
		path: "/stringouts/:stringoutId",
		scope: "selects:read",
		access: "path",
		summary: "Get a stringout with its items",
		description:
			"One stringout with every item you can see, in order, each with its select inlined. Items on videos outside the key's folders or kinds are left out and counted in hiddenItemCount; items whose select or video was deleted are counted in missingItemCount. ETag header for If-Match on PATCH and PUT items.",
		params: stringoutParams,
		status: 200,
		response: stringoutResponse,
		events: [],
		errors: ["not_found"],
		examples: [
			{
				params: { stringoutId: EX_STRINGOUT.id },
				response: { status: 200, body: { stringout: EX_STRINGOUT } },
			},
			{
				title: "Some items are on videos outside the key's folders",
				params: { stringoutId: EX_STRINGOUT.id },
				response: {
					status: 200,
					body: {
						stringout: {
							...EX_STRINGOUT,
							items: [EX_STRINGOUT.items?.[1]],
							itemCount: 3,
							hiddenItemCount: 2,
							durationSeconds: EX_SELECT.durationSeconds,
						},
					},
				},
			},
		],
	},
	{
		id: "stringouts.update",
		method: "PATCH",
		path: "/stringouts/:stringoutId",
		scope: "selects:write",
		access: "path",
		minRole: "member",
		summary: "Rename, describe or refile a stringout",
		description:
			"Changes name, description and folderId (null moves it to team level). Items change with PUT or POST /stringouts/:id/items. Send If-Match with the etag (412 when stale). A PATCH that changes nothing writes and emits nothing.",
		params: stringoutParams,
		body: updateStringoutBody,
		status: 200,
		response: stringoutResponse,
		events: ["stringout.updated"],
		bodyRules: { folders: [{ field: "folderId", action: "move a stringout" }] },
		ifMatch: true,
		errors: ["invalid_body", "invalid_folder", "precondition_failed", "outside_key_constraints"],
		examples: [
			{
				params: { stringoutId: EX_STRINGOUT.id },
				headers: { "If-Match": EX_STRINGOUT.etag },
				body: { name: "Launch: interview pulls v2" },
				response: {
					status: 200,
					body: { stringout: { ...EX_STRINGOUT, name: "Launch: interview pulls v2", ...at(T0) } },
				},
			},
		],
	},
	{
		id: "stringouts.delete",
		method: "DELETE",
		path: "/stringouts/:stringoutId",
		scope: "selects:delete",
		access: "path",
		minRole: "member",
		summary: "Delete a stringout (its selects stay)",
		description:
			"Deletes the stringout and its items; the selects and videos are kept. ?dryRun=true deletes nothing and reports how many items would go.",
		params: stringoutParams,
		query: lazySchema(() => z.object(dryRunQuery)),
		status: 200,
		response: containerDeleteResultSchema,
		events: ["stringout.deleted"],
		dryRun: true,
		errors: ["not_found"],
		examples: [
			{
				params: { stringoutId: EX_STRINGOUT.id },
				response: {
					status: 200,
					body: { id: EX_STRINGOUT.id, dryRun: false, deleted: true, removesItems: 2 },
				},
			},
		],
	},
	{
		id: "stringouts.set_items",
		method: "PUT",
		path: "/stringouts/:stringoutId/items",
		scope: "selects:write",
		access: "path",
		minRole: "member",
		summary: "Replace a stringout's items (reorder, add, remove)",
		description:
			`Sets the complete list of items in order (up to ${MAX_STRINGOUT_ITEMS}; [] empties it). Use it to reorder: GET the stringout, rearrange items, PUT them back with If-Match: <etag> (honoured here; 412 when someone changed it meanwhile). ` +
			"Every selectId must exist and be visible to the key. A key that can't see every current item (hiddenItemCount > 0) can't replace the list (403 outside_key_constraints): append with POST /stringouts/:id/items instead.",
		params: stringoutParams,
		body: setStringoutItemsBody,
		status: 200,
		response: stringoutResponse,
		events: ["stringout.updated"],
		errors: ["invalid_body", "not_found", "precondition_failed", "outside_key_constraints"],
		examples: [
			{
				title: "Swap the order",
				params: { stringoutId: EX_STRINGOUT.id },
				headers: { "If-Match": EX_STRINGOUT.etag },
				body: {
					items: [{ selectId: EX_SELECT.id }, { selectId: EX_SELECT_B.id, note: "Close on the wide" }],
				},
				response: {
					status: 200,
					body: {
						stringout: {
							...EX_STRINGOUT,
							items: [
								{ position: 0, selectId: EX_SELECT.id, note: null, select: EX_SELECT },
								{ position: 1, selectId: EX_SELECT_B.id, note: "Close on the wide", select: EX_SELECT_B },
							],
							...at(T0),
						},
					},
				},
			},
		],
	},
	{
		id: "stringouts.add_items",
		method: "POST",
		path: "/stringouts/:stringoutId/items",
		scope: "selects:write",
		access: "path",
		minRole: "member",
		summary: "Append or insert items in a stringout",
		description: `Adds items at the end, or before position at (0 = the start; positions are those GET returns). The stringout may hold at most ${MAX_STRINGOUT_ITEMS} items. Every selectId must exist and be visible to the key. Returns the whole stringout.`,
		params: stringoutParams,
		body: addStringoutItemsBody,
		status: 200,
		response: stringoutResponse,
		events: ["stringout.updated"],
		errors: ["invalid_body", "not_found", "outside_key_constraints"],
		examples: [
			{
				params: { stringoutId: EX_STRINGOUT.id },
				body: { items: [{ selectId: EX_SELECT_CUT.id, note: "End on the title" }] },
				response: {
					status: 200,
					body: {
						stringout: {
							...EX_STRINGOUT,
							items: [
								...(EX_STRINGOUT.items ?? []),
								{ position: 2, selectId: EX_SELECT_CUT.id, note: "End on the title", select: EX_SELECT_CUT },
							],
							itemCount: 3,
							durationSeconds: EX_STRINGOUT.durationSeconds + EX_SELECT_CUT.durationSeconds,
							...at(T0),
						},
					},
				},
			},
		],
	},
	{
		id: "stringouts.timeline",
		method: "GET",
		path: "/stringouts/:stringoutId/timeline",
		scope: "selects:read",
		access: "path",
		summary: "Export a stringout as OTIO, EDL or CSV",
		description:
			"The stringout as a timeline an NLE can import, one clip per item you can see, back to back. " +
			"format=otio (default): OpenTimelineIO JSON (Timeline.1 > Stack.1 > one video Track.1 of Clip.2), each clip an ExternalReference to the video's original file name (a MissingReference when it has none) with source_range from the select at the video's own frame rate, a marker carrying the select's name, note and colour, and metadata.kinema with the ids. Save it as .otio and import it in Resolve, or convert with otioconvert. " +
			"format=edl: CMX3600 text (AA/V cuts), reel = the original file name's stem (characters other than letters, digits, _ and - become _, at most 32), with FROM CLIP NAME, SOURCE FILE (when the video has a file) and COMMENT lines in ASCII; every timecode is at the timeline rate, non-drop-frame unless startTimecode is drop frame (HH:MM:SS;FF at 29.97 or 59.94). format=csv: one row per item with seconds and timecodes. " +
			"Frame rates: a clip uses its video's frame rate; when that is unknown, the timeline rate. The timeline rate is rate=, else the most common frame rate among the items' videos, else 24; metadata.kinema.frameRateAssumed marks clips that used it. Source timecodes count from 00:00:00:00 at the start of the file (embedded camera timecode is not read), so relink by file name. Items you can't see are left out (Kinema-Hidden-Items header, and in OTIO metadata).",
		params: stringoutParams,
		query: timelineQuery,
		status: 200,
		response: otioTimelineSchema,
		alsoReturns: ["text/plain (format=edl)", "text/csv (format=csv)"],
		events: [],
		errors: ["not_found", "invalid_query"],
		examples: [
			{
				title: "OTIO (abridged to the first clip)",
				params: { stringoutId: EX_STRINGOUT.id },
				query: { format: "otio" },
				response: { status: 200, body: EX_OTIO },
			},
		],
	},
	{
		id: "collections.list",
		method: "GET",
		path: "/collections",
		scope: "collections:read",
		access: "filtered",
		summary: "List collections",
		description:
			"Saved groups of videos you can see, as { data, nextCursor }: manual ones (a list) and smart ones (a saved GET /videos query). Filter by folder, ancestor, kind, q and createdBy. A folder-limited key sees only collections filed inside its folders. To read a collection's videos, GET /collections/:id/videos.",
		query: listCollectionsQuery,
		status: 200,
		response: lazySchema(() => listOf(collectionSchema)),
		events: [],
		errors: ["invalid_query", "invalid_cursor"],
		examples: [
			{
				query: { folder: EX_FOLDER.id },
				response: { status: 200, body: { data: [EX_SMART, EX_MANUAL], nextCursor: null } },
			},
		],
	},
	{
		id: "collections.create",
		method: "POST",
		path: "/collections",
		scope: "collections:write",
		access: "filtered",
		minRole: "member",
		summary: "Save a group of videos: manual or smart",
		description:
			`kind manual: a hand-picked list (videoIds, up to ${MAX_COLLECTION_VIDEOS}; change it with POST /collections/:id/videos). kind smart: filter is a GET /videos query (the same parameters and rules, without limit, cursor or expand), validated against that operation and evaluated live on every read, so new matching videos appear by themselves. ` +
			"folderId files it in a folder (team level when omitted; a folder-limited key must give one of its folders). Reads always go through the reader's own visibility, so a shared collection never shows a key videos outside its folders.",
		body: createCollectionBody,
		status: 201,
		response: collectionResponse,
		events: ["collection.created"],
		bodyRules: {
			folders: [{ field: "folderId", absentIsTopLevel: true, action: "create a collection" }],
			videos: [{ field: "videoIds", action: "add videos to a collection" }],
		},
		errors: ["invalid_body", "invalid_folder", "not_found", "outside_key_constraints"],
		examples: [
			{
				title: "Smart: raw clips under Day 1 still in review",
				body: {
					kind: "smart",
					name: EX_SMART.name,
					description: EX_SMART.description,
					folderId: EX_FOLDER.id,
					filter: EX_SMART.filter,
				},
				response: { status: 201, body: { collection: EX_SMART } },
			},
			{
				title: "Manual",
				body: { kind: "manual", name: EX_MANUAL.name, folderId: EX_FOLDER.id, videoIds: EX_MANUAL.videoIds },
				response: { status: 201, body: { collection: EX_MANUAL } },
			},
			{
				title: "A filter GET /videos doesn't accept",
				body: { kind: "smart", name: "Typo", folderId: EX_FOLDER.id, filter: { knd: "raw" } },
				response: {
					status: 400,
					body: exError("invalid_body", 'filter: GET /videos has no parameter "knd".'),
				},
			},
		],
	},
	{
		id: "collections.get",
		method: "GET",
		path: "/collections/:collectionId",
		scope: "collections:read",
		access: "path",
		summary: "Get a collection",
		description:
			"One collection. Manual: videoIds lists the members you can see (hiddenVideoCount counts the rest). Smart: filter is the stored query; list its current videos with GET /collections/:id/videos. ETag header for If-Match.",
		params: collectionParams,
		status: 200,
		response: collectionResponse,
		events: [],
		errors: ["not_found"],
		examples: [
			{ params: { collectionId: EX_SMART.id }, response: { status: 200, body: { collection: EX_SMART } } },
		],
	},
	{
		id: "collections.update",
		method: "PATCH",
		path: "/collections/:collectionId",
		scope: "collections:write",
		access: "path",
		minRole: "member",
		summary: "Rename, refile or change a smart collection's query",
		description:
			"Changes name, description, folderId (null for team level) and, for smart collections, filter (replaced whole, validated like on create; 400 on a manual collection). Members of a manual collection change with POST /collections/:id/videos. Send If-Match with the etag (412 when stale).",
		params: collectionParams,
		body: updateCollectionBody,
		status: 200,
		response: collectionResponse,
		events: ["collection.updated"],
		bodyRules: { folders: [{ field: "folderId", action: "move a collection" }] },
		ifMatch: true,
		errors: ["invalid_body", "invalid_folder", "precondition_failed", "outside_key_constraints"],
		examples: [
			{
				params: { collectionId: EX_SMART.id },
				headers: { "If-Match": EX_SMART.etag },
				body: { filter: { ancestor: EX_SUBFOLDER.id, kind: "raw" } },
				response: {
					status: 200,
					body: {
						collection: { ...EX_SMART, filter: { ancestor: EX_SUBFOLDER.id, kind: "raw" }, ...at(T0) },
					},
				},
			},
		],
	},
	{
		id: "collections.delete",
		method: "DELETE",
		path: "/collections/:collectionId",
		scope: "collections:write",
		access: "path",
		minRole: "member",
		summary: "Delete a collection (its videos stay)",
		description:
			"Deletes the collection; the videos are untouched. ?dryRun=true deletes nothing and reports how many memberships would go.",
		params: collectionParams,
		query: lazySchema(() => z.object(dryRunQuery)),
		status: 200,
		response: containerDeleteResultSchema,
		events: ["collection.deleted"],
		dryRun: true,
		errors: ["not_found"],
		examples: [
			{
				params: { collectionId: EX_MANUAL.id },
				query: { dryRun: true },
				response: { status: 200, body: { id: EX_MANUAL.id, dryRun: true, deleted: false, removesItems: 2 } },
			},
		],
	},
	{
		id: "collections.list_videos",
		method: "GET",
		path: "/collections/:collectionId/videos",
		scope: "collections:read",
		access: "path",
		summary: "List a collection's videos",
		description:
			"The videos in a collection, paged ({ data, nextCursor }), always through your own visibility: a folder- or kind-limited key never sees videos outside its limits, whoever made the collection. Manual: in the order added. Smart: the stored query run now through GET /videos (same results, order and paging as calling it yourself). Also needs videos:read.",
		params: collectionParams,
		query: collectionVideosQuery,
		status: 200,
		response: lazySchema(() => listOf(videoSchema)),
		events: [],
		errors: ["not_found", "invalid_cursor", "insufficient_scope"],
		examples: [
			{
				params: { collectionId: EX_SMART.id },
				query: { limit: 50 },
				response: { status: 200, body: { data: [EX_RAW], nextCursor: null } },
			},
		],
	},
	{
		id: "collections.update_videos",
		method: "POST",
		path: "/collections/:collectionId/videos",
		scope: "collections:write",
		access: "path",
		minRole: "member",
		summary: "Add and remove videos in a manual collection",
		description: `add appends videos (ones already in it keep their place); remove takes them out; both may be sent together. At most ${MAX_COLLECTION_VIDEOS} members. Every id must be a video the key can see (403 outside_key_constraints) that exists (404). 400 on a smart collection (change its filter instead). Returns the collection; emits collection.updated when something changed.`,
		params: collectionParams,
		body: collectionVideosBody,
		status: 200,
		response: collectionResponse,
		events: ["collection.updated"],
		bodyRules: {
			videos: [
				{ field: "add", action: "add videos to a collection" },
				{ field: "remove", action: "remove videos from a collection" },
			],
		},
		errors: ["invalid_body", "not_found", "outside_key_constraints"],
		examples: [
			{
				params: { collectionId: EX_MANUAL.id },
				body: { add: [EX_VIDEO.id], remove: ["v_raw_a002"] },
				response: {
					status: 200,
					body: {
						collection: { ...EX_MANUAL, videoIds: [EX_RAW.id, EX_VIDEO.id], videoCount: 2, ...at(T0) },
					},
				},
			},
		],
	},
] as const satisfies readonly Operation[];
