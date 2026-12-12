// Registry entries for videos, versions and variants, links and bulk update.
// Routes: apps/worker/api/videos.ts, apps/worker/api/versions.ts, apps/worker/api/links.ts.
import { z } from "zod";
import {
	bulkUpdateVideosBody,
	createVariantBody,
	createVersionBody,
	createVideoBody,
	deleteResultSchema,
	listOf,
	reorderVersionsBody,
	setLinksBody,
	updateVideoBody,
	type VersionGroup,
	VIDEO_KINDS,
	VIDEO_STATUSES,
	type Video,
	versionGroupSchema,
	videoExpandedSchema,
	videoSchema,
	WORKFLOW_STATUSES,
} from "../contract.ts";
import { lazySchema } from "../lazy.ts";
import type { Operation } from "../operations.ts";
import {
	boolParam,
	dryRunQuery,
	enumListParam,
	epochMsParam,
	expandParam,
	idListParam,
	pageQuery,
} from "../query.ts";
import {
	EX_AGENT_COMMENT,
	EX_COMMENT,
	EX_FOLDER,
	EX_NEW_VIDEO,
	EX_RAW,
	EX_SUBFOLDER,
	EX_VARIANT_STEEL,
	EX_VARIANT_WARM,
	EX_VIDEO,
	exError,
	T0,
} from "./examples.ts";

// ---------------------------------------------------------------------------
// Schemas

/** Sort orders for GET /videos. */
export const VIDEO_LIST_SORTS = ["recent", "created", "-created", "title"] as const;
export type VideoListSort = (typeof VIDEO_LIST_SORTS)[number];

/** Values GET /videos/:videoId accepts in expand=. */
export const VIDEO_EXPANDS = [
	"folder",
	"versions",
	"variants",
	"links",
	"comments",
	"comments.open",
] as const;
export type VideoExpand = (typeof VIDEO_EXPANDS)[number];

/** Caps on inlined lists (expand=); `truncated` reports more. */
export const VIDEO_EXPAND_CAPS = { versions: 100, variants: 50, links: 100, comments: 200 } as const;

/** Most ids GET /videos?ids= takes. */
export const MAX_LIST_IDS = 100;

const videoParams = lazySchema(() =>
	z.object({
		videoId: z.string().min(1).describe("Any video id: one version (or variant) of a cut, or a raw clip."),
	}),
);

const linkParams = lazySchema(() =>
	z.object({
		videoId: z.string().min(1).describe("The cut or raw clip whose links change."),
		otherId: z
			.string()
			.min(1)
			.describe("The video on the other end: a raw clip for a cut, a cut for a raw clip."),
	}),
);

export const listVideosQuery = lazySchema(() =>
	z.object({
		folder: z
			.string()
			.min(1)
			.optional()
			.describe("Only videos directly in this folder (not its subfolders)."),
		ancestor: z
			.string()
			.min(1)
			.optional()
			.describe("Only videos in this folder or anywhere below it (the whole subtree)."),
		kind: enumListParam(VIDEO_KINDS, "Kinds"),
		media: z.enum(["photo", "video"]).optional().describe("Filter by media type across cuts and raw files."),
		status: enumListParam(VIDEO_STATUSES, "File pipeline states"),
		field: z.string().max(80).optional().describe("Custom metadata field id"),
		value: z.string().max(500).optional().describe("Exact field value. Omit to find any assigned value."),
		workflowStatus: enumListParam(WORKFLOW_STATUSES, "Review states"),
		q: z.string().trim().max(200).optional().describe("Title contains this text (case-insensitive)."),
		linkedTo: z
			.string()
			.min(1)
			.optional()
			.describe("A video id: the raw clips this cut uses, or the cuts that use this raw clip."),
		updatedAfter: epochMsParam
			.optional()
			.describe("Only videos changed after this time, epoch milliseconds."),
		latestOnly: boolParam
			.optional()
			.describe(
				"true (default): only each stack's head. false: every version and variant. stack and ids imply false.",
			),
		stack: z.string().min(1).optional().describe("Every video of this stack (any of its video ids works)."),
		ids: idListParam("Get these videos in one call; missing or hidden ids are left out", MAX_LIST_IDS),
		sort: z
			.enum(VIDEO_LIST_SORTS)
			.default("recent")
			.describe(
				"recent (last changed first, default), created (oldest first), -created (newest first) or title.",
			),
		expand: expandParam(["folder"]),
		...pageQuery,
	}),
);

export const getVideoQuery = lazySchema(() => z.object({ expand: expandParam(VIDEO_EXPANDS) }));

export const deleteVideoQuery = lazySchema(() =>
	z.object({
		stack: boolParam
			.optional()
			.describe("true: delete every version and variant of this video's stack, not just this one."),
		...dryRunQuery,
	}),
);

export const linksQuery = lazySchema(() => z.object({ ...pageQuery }));

const videoResponse = lazySchema(() => z.object({ video: videoSchema }));
const videoExpandedResponse = lazySchema(() => z.object({ video: videoExpandedSchema }));

// ---------------------------------------------------------------------------
// Example data: a cut stack (v1, v2, then v3 graded two ways) and its footage.

const at = (ms: number) => ({ createdAt: ms, updatedAt: ms, etag: String(ms) });

const EX_V1: Video = {
	...EX_VIDEO,
	id: "v_launch1",
	versionNumber: 1,
	isHead: false,
	workflowStatus: "rework",
	commentCount: 9,
	unresolvedCommentCount: 0,
	...at(T0 - 10_800_000),
};
const EX_V2: Video = { ...EX_V1, id: "v_launch2", versionNumber: 2, commentCount: 4, ...at(T0 - 7_200_000) };
const EX_V4: Video = {
	...EX_NEW_VIDEO,
	id: "v_launch4",
	kind: "cut",
	title: EX_VIDEO.title,
	resolutionTier: EX_VIDEO.resolutionTier,
	stackId: EX_VIDEO.stackId,
	versionNumber: 4,
	isHead: true,
};

const EX_GROUPS: VersionGroup[] = [
	{ versionNumber: 1, pickedId: null, variants: [EX_V1] },
	{ versionNumber: 2, pickedId: null, variants: [EX_V2] },
	{ versionNumber: 3, pickedId: EX_VARIANT_WARM.id, variants: [EX_VARIANT_WARM, EX_VARIANT_STEEL] },
];

const EX_RAW_B: Video = { ...EX_RAW, id: "v_raw_a002", stackId: "v_raw_a002", title: "A002_C003" };

const EX_FOLDER_REF = {
	id: EX_SUBFOLDER.id,
	name: EX_SUBFOLDER.name,
	path: [
		{ id: EX_FOLDER.id, name: EX_FOLDER.name },
		{ id: EX_SUBFOLDER.id, name: EX_SUBFOLDER.name },
	],
};

const SAME_AS_GET =
	"The video is returned as in GET /videos/:videoId without expansions; its etag changes with every edit.";

// ---------------------------------------------------------------------------

export const VIDEO_OPERATIONS = [
	{
		id: "videos.list",
		method: "GET",
		path: "/videos",
		scope: "videos:read",
		access: "filtered",
		summary: "List videos across the team, with filters",
		description:
			"The team-wide video list: every filter is optional and they combine (AND). By default it returns each stack's head only (latestOnly=true): one row per cut, whatever its versions and variants, and one per raw clip. Use folder for one folder, ancestor for a folder and everything below it, kind=raw for footage, linkedTo to see what a cut was made from, updatedAfter to sync changes, and sort=recent for an overview. stack=<id> lists every version and variant of one stack, and ids=a,b,c fetches up to 100 videos in one call (missing or hidden ids are left out); both include non-head videos. For text search across folders, comments and transcripts use GET /search; for one video with its versions, links and comments use GET /videos/:videoId with expand. A key limited to some folders or kinds sees only videos inside them.",
		query: listVideosQuery,
		status: 200,
		response: lazySchema(() => listOf(videoExpandedSchema)),
		expand: ["folder"],
		events: [],
		errors: ["invalid_query", "invalid_cursor", "invalid_expand"],
		examples: [
			{
				title: "Cuts under a folder, most recently changed first",
				query: { ancestor: EX_FOLDER.id, kind: "cut", sort: "recent", limit: 20 },
				response: { status: 200, body: { data: [EX_VIDEO], nextCursor: null } },
			},
			{
				title: "Raw clips a cut uses, with their folder paths",
				query: { linkedTo: EX_VIDEO.id, expand: "folder" },
				response: { status: 200, body: { data: [{ ...EX_RAW, folder: EX_FOLDER_REF }], nextCursor: null } },
			},
			{
				title: "Get several videos at once",
				query: { ids: `${EX_VARIANT_WARM.id},${EX_VARIANT_STEEL.id},v_gone` },
				response: { status: 200, body: { data: [EX_VARIANT_WARM, EX_VARIANT_STEEL], nextCursor: null } },
			},
		],
	},
	{
		id: "videos.create",
		method: "POST",
		path: "/videos",
		scope: "videos:write",
		access: "filtered",
		minRole: "member",
		summary: "Create a video awaiting its files",
		description:
			"Creates a new video (version 1 of a new stack) in a folder, with status uploading and no files yet. Upload next: POST /videos/:id/files/source/uploads (multipart), PUT /videos/:id/files/source (up to 100 MB) or POST /videos/:id/files/source/import (from a URL). To add a version to an existing cut use POST /videos/:id/versions instead, and for an alternative of the same version POST /videos/:id/variants. kind is cut (an edit under review, can have versions) or raw (camera footage, a single video). variant names the first version's look; omit it for an unlabelled video. 404 if the folder doesn't exist.",
		body: createVideoBody,
		status: 201,
		response: videoResponse,
		events: ["video.created"],
		bodyRules: { folders: [{ field: "folderId", action: "create a video" }], kind: "kind" },
		errors: ["not_found", "outside_key_constraints", "forbidden"],
		examples: [
			{
				body: { folderId: EX_FOLDER.id, kind: "raw", title: "Interview A-cam" },
				response: { status: 201, body: { video: EX_NEW_VIDEO } },
			},
			{
				title: "A folder outside the key's folders",
				body: { folderId: "f_other", kind: "cut", title: "Teaser" },
				response: {
					status: 403,
					body: exError(
						"outside_key_constraints",
						"This API key can't create a video outside its folders.",
						"Use a key without a folder or kind limit, or stay inside this key's folders.",
					),
				},
			},
		],
	},
	{
		id: "videos.get",
		method: "GET",
		path: "/videos/:videoId",
		scope: "videos:read",
		access: "path",
		summary: "Get a video, optionally with its stack, links and comments",
		description: `One video (a single version or variant). expand= inlines related objects in the same call: folder (name and path), versions (the whole stack grouped by version, oldest first, up to ${VIDEO_EXPAND_CAPS.versions} versions), variants (this version's alternatives, this one included, up to ${VIDEO_EXPAND_CAPS.variants}), links (raw clips this cut uses, or cuts using this raw clip, up to ${VIDEO_EXPAND_CAPS.links}), comments (all, up to ${VIDEO_EXPAND_CAPS.comments}, by time) or comments.open (unresolved threads with their replies); comment expansions need comments:read. Each inlined list reports truncated; page through the full list with GET /videos/:id/versions, GET /videos/:id/links or GET /comments?video=. The ETag header and etag field go in If-Match on PATCH.`,
		params: videoParams,
		query: getVideoQuery,
		status: 200,
		response: videoExpandedResponse,
		expand: VIDEO_EXPANDS,
		events: [],
		errors: ["not_found", "invalid_expand", "insufficient_scope"],
		examples: [
			{
				params: { videoId: EX_VARIANT_WARM.id },
				query: { expand: "folder,versions,links,comments.open" },
				response: {
					status: 200,
					body: {
						video: {
							...EX_VARIANT_WARM,
							folder: {
								id: EX_FOLDER.id,
								name: EX_FOLDER.name,
								path: [{ id: EX_FOLDER.id, name: EX_FOLDER.name }],
							},
							versions: { data: EX_GROUPS, truncated: false },
							links: { data: [EX_RAW, EX_RAW_B], truncated: false },
							comments: {
								data: [EX_COMMENT, EX_AGENT_COMMENT].map((c) => ({ ...c, videoId: EX_VARIANT_WARM.id })),
								truncated: false,
							},
						},
					},
				},
			},
			{
				title: "Not found (or outside the key's folders)",
				params: { videoId: "v_missing" },
				response: { status: 404, body: exError("not_found", "Video not found.") },
			},
		],
	},
	{
		id: "videos.update",
		method: "PATCH",
		path: "/videos/:videoId",
		scope: "videos:write",
		access: "path",
		minRole: "member",
		ifMatch: true,
		summary: "Edit a video: title, review status, move, variant name, pick",
		description: `Changes only the fields sent. folderId moves the whole stack (every version and variant) to another folder (400 invalid_folder if it doesn't exist). variant renames this alternative (null makes it unlabelled; 409 variant_exists if another video of the same version has that name). picked: true makes this the chosen variant of its version and unpicks its siblings; the picked variant of the highest version becomes the stack's head (what folder cards and latestOnly lists show). Send If-Match with the etag from your last read to avoid overwriting someone else's change (412 when stale). To change many videos at once use POST /videos/bulk-update. ${SAME_AS_GET}`,
		params: videoParams,
		body: updateVideoBody,
		status: 200,
		response: videoResponse,
		events: ["video.updated", "video.variant.picked"],
		bodyRules: { folders: [{ field: "folderId", action: "move a video" }] },
		errors: ["precondition_failed", "variant_exists", "invalid_folder", "outside_key_constraints"],
		examples: [
			{
				title: "Approve a cut",
				params: { videoId: EX_VIDEO.id },
				headers: { "If-Match": EX_VIDEO.etag },
				body: { workflowStatus: "done" },
				response: { status: 200, body: { video: { ...EX_VIDEO, workflowStatus: "done", ...at(T0) } } },
			},
			{
				title: "Pick a variant",
				params: { videoId: EX_VARIANT_STEEL.id },
				body: { picked: true },
				response: {
					status: 200,
					body: { video: { ...EX_VARIANT_STEEL, picked: true, isHead: true, ...at(T0) } },
				},
			},
			{
				title: "Stale If-Match",
				params: { videoId: EX_VIDEO.id },
				headers: { "If-Match": String(T0 - 900_000) },
				body: { title: "Launch film (final)" },
				response: {
					status: 412,
					body: exError("precondition_failed", "The resource changed since you read it."),
				},
			},
		],
	},
	{
		id: "videos.delete",
		method: "DELETE",
		path: "/videos/:videoId",
		scope: "videos:delete",
		access: "path",
		minRole: "member",
		dryRun: true,
		summary: "Delete a video, or its whole stack",
		description:
			"Deletes one video (a version or variant) with its comments, links and files; stack=true deletes every version and variant of its stack. If it was the stack's head, the next head is chosen by the usual rule (the picked, else newest, variant of the highest remaining version). dryRun=true deletes nothing and returns the same counts, ids and bytes, so check first. Recently deleted retains the files, comments and Mux assets for 30 days. The remaining versions keep their numbers; use PATCH /videos/:id/versions to renumber.",
		params: videoParams,
		query: deleteVideoQuery,
		status: 200,
		response: deleteResultSchema,
		events: ["video.deleted"],
		errors: ["not_found", "forbidden"],
		examples: [
			{
				title: "What deleting the whole stack would remove",
				params: { videoId: EX_VIDEO.id },
				query: { stack: true, dryRun: true },
				response: {
					status: 200,
					body: {
						id: EX_VIDEO.id,
						dryRun: true,
						deleted: false,
						removes: { folders: 0, videos: 4, comments: 19, files: 8, bytes: 88_835_358_720 },
						folderIds: [],
						videoIds: [EX_V1.id, EX_V2.id, EX_VARIANT_WARM.id, EX_VARIANT_STEEL.id],
						commentIds: [EX_COMMENT.id, EX_AGENT_COMMENT.id],
					},
				},
			},
			{
				title: "Delete one variant",
				params: { videoId: EX_VARIANT_STEEL.id },
				response: {
					status: 200,
					body: {
						id: EX_VARIANT_STEEL.id,
						dryRun: false,
						deleted: true,
						removes: { folders: 0, videos: 1, comments: 0, files: 2, bytes: 22_208_839_680 },
						folderIds: [],
						videoIds: [EX_VARIANT_STEEL.id],
						commentIds: [],
					},
				},
			},
		],
	},
	{
		id: "videos.bulk_update",
		method: "POST",
		path: "/videos/bulk-update",
		scope: "videos:write",
		access: "filtered",
		minRole: "member",
		summary: "Set the same fields on up to 100 videos",
		description:
			"Applies one patch (title, description, workflowStatus, folderId) to every listed video, all or nothing: if any id is missing (404) or the folder is invalid, nothing changes. folderId moves each video's whole stack. Emits one video.updated per listed video that actually changed. Use it instead of many PATCH /videos/:id calls, e.g. to approve a batch of cuts or file footage into a folder. Returns the videos in the order given (nextCursor null).",
		body: bulkUpdateVideosBody,
		status: 200,
		response: lazySchema(() => listOf(videoSchema)),
		events: ["video.updated"],
		bodyRules: {
			videos: [{ field: "ids", action: "update videos" }],
			folders: [{ field: "patch.folderId", action: "move videos" }],
		},
		errors: ["not_found", "invalid_folder", "outside_key_constraints"],
		examples: [
			{
				title: "File footage into a subfolder",
				body: { ids: [EX_RAW.id, EX_RAW_B.id], patch: { folderId: EX_SUBFOLDER.id } },
				response: { status: 200, body: { data: [EX_RAW, EX_RAW_B], nextCursor: null } },
			},
			{
				title: "One id doesn't exist: nothing changes",
				body: { ids: [EX_VIDEO.id, "v_missing"], patch: { workflowStatus: "done" } },
				response: { status: 404, body: exError("not_found", "Video not found: v_missing.") },
			},
		],
	},
	{
		id: "versions.list",
		method: "GET",
		path: "/videos/:videoId/versions",
		scope: "videos:read",
		access: "path",
		summary: "List a stack's versions with their variants",
		description:
			'The whole stack of the given video (any version or variant of it), oldest version first, each with its variants oldest first and pickedId (the chosen variant, or null). Most versions have one unlabelled variant. Versions are revisions over time (v1, v2, v3); variants are alternatives of the same revision ("Warm", "Steel blue"). The head (isHead) is the picked, else newest, variant of the highest version. Not paged: nextCursor is always null. For one video with this inlined use GET /videos/:id?expand=versions.',
		params: videoParams,
		status: 200,
		response: lazySchema(() => listOf(versionGroupSchema)),
		events: [],
		errors: ["not_found"],
		examples: [
			{
				params: { videoId: EX_VARIANT_WARM.id },
				response: { status: 200, body: { data: EX_GROUPS, nextCursor: null } },
			},
		],
	},
	{
		id: "versions.create",
		method: "POST",
		path: "/videos/:videoId/versions",
		scope: "videos:write",
		access: "path",
		minRole: "member",
		summary: "Add a new version on top of a cut's stack",
		description:
			"Creates the next version (highest version number + 1) of the stack the given cut belongs to, in the same folder, awaiting its files; it becomes the stack's head. title and resolutionTier default to the current head's; variant labels the new version's first variant. The new version starts with the head's links to raw clips. Only cuts have versions (400 invalid_version for raw clips). For an alternative of an existing version (another grade or mix) use POST /videos/:id/variants instead. Upload next, as for POST /videos.",
		params: videoParams,
		body: createVersionBody,
		status: 201,
		response: videoResponse,
		events: ["video.created"],
		errors: ["not_found", "invalid_version"],
		examples: [
			{
				params: { videoId: EX_VIDEO.id },
				body: {},
				response: { status: 201, body: { video: EX_V4 } },
			},
			{
				title: "Raw clips have no versions",
				params: { videoId: EX_RAW.id },
				body: { title: "A001_C014 regrade" },
				response: {
					status: 400,
					body: exError(
						"invalid_version",
						"Only cuts have versions.",
						"Create a new raw clip with POST /videos.",
					),
				},
			},
		],
	},
	{
		id: "versions.reorder",
		method: "PATCH",
		path: "/videos/:videoId/versions",
		scope: "videos:write",
		access: "path",
		minRole: "member",
		summary: "Renumber a stack's versions",
		description:
			"Sets the order of a stack's versions: order lists every version exactly once, oldest first, each named by any one of its video ids (variants move with their version). Versions are renumbered 1..n and the head is recomputed (the highest version's pick, else its newest variant). 400 invalid_order if a version is missing, repeated or from another stack; 409 conflict if the stack changed meanwhile. Returns the stack as GET /videos/:id/versions does.",
		params: videoParams,
		body: reorderVersionsBody,
		status: 200,
		response: lazySchema(() => listOf(versionGroupSchema)),
		events: ["video.updated"],
		errors: ["invalid_order", "conflict"],
		examples: [
			{
				params: { videoId: EX_V1.id },
				body: { order: [EX_V2.id, EX_V1.id, EX_VARIANT_STEEL.id] },
				response: {
					status: 200,
					body: {
						data: [
							{ versionNumber: 1, pickedId: null, variants: [{ ...EX_V2, versionNumber: 1 }] },
							{ versionNumber: 2, pickedId: null, variants: [{ ...EX_V1, versionNumber: 2 }] },
							EX_GROUPS[2],
						],
						nextCursor: null,
					},
				},
			},
			{
				title: "A version left out",
				params: { videoId: EX_V1.id },
				body: { order: [EX_V2.id, EX_V1.id] },
				response: {
					status: 400,
					body: exError("invalid_order", "List every version of the stack exactly once (3 versions, got 2)."),
				},
			},
		],
	},
	{
		id: "variants.create",
		method: "POST",
		path: "/videos/:videoId/variants",
		scope: "videos:write",
		access: "path",
		minRole: "member",
		summary: "Add an alternative (variant) of a cut's version",
		description:
			'Creates a sibling of the given cut at the same version number, e.g. another grade ("Steel blue") of v3, awaiting its files. Each variant is its own video (files, comments, playback). The name must be unique within the version (409 variant_exists). It starts with the given video\'s links to raw clips. If no variant of the version is picked, the newest variant becomes the head; pick one with PATCH /videos/:id { "picked": true }. Only cuts have variants (400 invalid_version). For a new revision use POST /videos/:id/versions instead.',
		params: videoParams,
		body: createVariantBody,
		status: 201,
		response: videoResponse,
		events: ["video.variant.created"],
		errors: ["not_found", "variant_exists", "invalid_version"],
		examples: [
			{
				params: { videoId: EX_VARIANT_WARM.id },
				body: { variant: "Steel blue" },
				response: { status: 201, body: { video: EX_VARIANT_STEEL } },
			},
			{
				title: "The name is taken in this version",
				params: { videoId: EX_VARIANT_WARM.id },
				body: { variant: "Warm" },
				response: {
					status: 409,
					body: exError("variant_exists", 'Version 3 already has a variant named "Warm".'),
				},
			},
		],
	},
	{
		id: "links.list",
		method: "GET",
		path: "/videos/:videoId/links",
		scope: "videos:read",
		access: "path",
		summary: "List the raw clips a cut uses, or the cuts using a raw clip",
		description:
			"Links join a cut (one version) to the raw clips it was edited from. For a cut this lists its raw clips by title; for a raw clip, the cuts that use it, newest first. Only videos visible to the caller are listed. Paged with limit and cursor. GET /videos?linkedTo=<id>&latestOnly=false gives the same set with the list filters and expand=folder.",
		params: videoParams,
		query: linksQuery,
		status: 200,
		response: lazySchema(() => listOf(videoSchema)),
		events: [],
		errors: ["not_found", "invalid_cursor"],
		examples: [
			{
				params: { videoId: EX_VIDEO.id },
				query: { limit: 50 },
				response: { status: 200, body: { data: [EX_RAW, EX_RAW_B], nextCursor: null } },
			},
		],
	},
	{
		id: "links.set",
		method: "PUT",
		path: "/videos/:videoId/links",
		scope: "videos:write",
		access: "path",
		minRole: "member",
		summary: "Replace a video's links",
		description:
			"Sets the complete list of videos linked to this one: raw clips for a cut, cuts for a raw clip, all in the same team (400 invalid_link otherwise). An empty list removes every link. Links to videos the calling key can't see are kept. To add or remove one link use POST or DELETE /videos/:id/links/:otherId. Returns the full list (nextCursor null).",
		params: videoParams,
		body: setLinksBody,
		status: 200,
		response: lazySchema(() => listOf(videoSchema)),
		events: ["video.updated"],
		bodyRules: { videos: [{ field: "videoIds", action: "link videos" }] },
		errors: ["invalid_link", "outside_key_constraints"],
		examples: [
			{
				params: { videoId: EX_VIDEO.id },
				body: { videoIds: [EX_RAW.id, EX_RAW_B.id] },
				response: { status: 200, body: { data: [EX_RAW, EX_RAW_B], nextCursor: null } },
			},
			{
				title: "A cut linked to another cut",
				params: { videoId: EX_VIDEO.id },
				body: { videoIds: [EX_V2.id] },
				response: { status: 400, body: exError("invalid_link", "A cut can only link to raw clips.") },
			},
		],
	},
	{
		id: "links.add",
		method: "POST",
		path: "/videos/:videoId/links/:otherId",
		scope: "videos:write",
		access: "path",
		minRole: "member",
		summary: "Link one raw clip and one cut",
		description:
			"Adds one link between a cut and a raw clip in the same team (either may be :videoId; 400 invalid_link otherwise). Adding a link that exists changes nothing and emits no event. Returns the full list of :videoId's links (nextCursor null).",
		params: linkParams,
		status: 200,
		response: lazySchema(() => listOf(videoSchema)),
		events: ["video.updated"],
		errors: ["not_found", "invalid_link"],
		examples: [
			{
				params: { videoId: EX_VIDEO.id, otherId: EX_RAW_B.id },
				response: { status: 200, body: { data: [EX_RAW, EX_RAW_B], nextCursor: null } },
			},
		],
	},
	{
		id: "links.remove",
		method: "DELETE",
		path: "/videos/:videoId/links/:otherId",
		scope: "videos:write",
		access: "path",
		minRole: "member",
		summary: "Unlink one raw clip and one cut",
		description:
			"Removes the link between :videoId and :otherId if there is one (no event when there wasn't). Neither video is deleted. Returns the remaining list of :videoId's links (nextCursor null).",
		params: linkParams,
		status: 200,
		response: lazySchema(() => listOf(videoSchema)),
		events: ["video.updated"],
		errors: ["not_found"],
		examples: [
			{
				params: { videoId: EX_VIDEO.id, otherId: EX_RAW_B.id },
				response: { status: 200, body: { data: [EX_RAW], nextCursor: null } },
			},
		],
	},
] as const satisfies readonly Operation[];
