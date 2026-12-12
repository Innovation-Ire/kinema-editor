// Registry entries: folders (the `projects` table), whole-subtree trees, and
// search (which needs folders:read and spans folders, videos, comments and
// transcripts).
import { z } from "zod";
import {
	createFolderBody,
	deleteResultSchema,
	folderExpandedSchema,
	folderSchema,
	folderTreeSchema,
	listOf,
	SEARCH_TYPES,
	searchHitSchema,
	updateFolderBody,
	VIDEO_KINDS,
} from "../contract.ts";
import { lazySchema } from "../lazy.ts";
import type { Operation } from "../operations.ts";
import { boolParam, dryRunQuery, enumListParam, expandParam, pageQuery } from "../query.ts";
import { EX_COMMENT, EX_FOLDER, EX_RAW, EX_SUBFOLDER, EX_VIDEO, exError, summary, T0 } from "./examples.ts";

export const FOLDER_SORTS = ["name", "-name", "created", "-created", "updated", "-updated"] as const;
export const FOLDER_LIST_EXPAND = ["path", "counts"] as const;
export const FOLDER_GET_EXPAND = ["path", "children", "videos", "counts", "storage"] as const;

/** Inlined lists on GET /folders/:folderId. */
export const FOLDER_CHILDREN_CAP = 200;
export const FOLDER_VIDEOS_CAP = 200;
/** GET /folders/:folderId/tree. */
export const TREE_FOLDER_CAP = 2000;
export const TREE_VIDEO_CAP = 5000;

const folderParams = lazySchema(() =>
	z.object({ folderId: z.string().describe("The folder's id (from GET /folders).") }),
);
const folderResponse = lazySchema(() => z.object({ folder: folderSchema }));

const EX_PATH = [{ id: EX_FOLDER.id, name: EX_FOLDER.name }];
const EX_SUB_PATH = [...EX_PATH, { id: EX_SUBFOLDER.id, name: EX_SUBFOLDER.name }];
const EX_COUNTS = { folders: 1, videos: 1, cuts: 1, rawClips: 0, openComments: 2 };
const EX_STORAGE = { bytes: 22_208_839_680, sourceBytes: 21_474_836_480, proxyBytes: 734_003_200 };
const EX_SUB_FOLDER_2 = {
	...EX_SUBFOLDER,
	id: "f_day2",
	name: "Day 2 footage",
};

export const FOLDER_OPERATIONS = [
	{
		id: "folders.list",
		method: "GET",
		path: "/folders",
		scope: "folders:read",
		access: "filtered",
		summary: "List folders: one level, a whole subtree, or by name",
		description:
			"Lists folders. With no filters it returns the top level (for a key limited to some folders, the top level is the key's own folders). `parent=root` or `parent=<id>` lists one level; `ancestor=<id>` lists every folder below that one at any depth (not the folder itself); `q` matches a substring of the name anywhere in the team. Sort with `sort`: name (default), -name, created, -created, updated or -updated (newest first with the minus). `expand=path` adds each folder's breadcrumbs, `expand=counts` its direct subfolder, video and open comment counts. A parent or ancestor the key can't see matches nothing. For a folder and everything inside it in one call, use GET /folders/:folderId/tree.",
		query: lazySchema(() =>
			z.object({
				parent: z
					.string()
					.min(1)
					.optional()
					.describe(
						'"root" for the top level, or a folder id for its direct subfolders. Default root when neither ancestor nor q is given.',
					),
				ancestor: z
					.string()
					.min(1)
					.optional()
					.describe("Every folder below this one, at any depth (not the folder itself)."),
				q: z
					.string()
					.trim()
					.min(1)
					.max(200)
					.optional()
					.describe("Substring of the folder name, case-insensitive."),
				sort: z
					.enum(FOLDER_SORTS)
					.default("name")
					.describe("name (default), -name, created, -created, updated or -updated."),
				expand: expandParam(FOLDER_LIST_EXPAND),
				...pageQuery,
			}),
		),
		response: lazySchema(() => listOf(folderExpandedSchema)),
		status: 200,
		expand: FOLDER_LIST_EXPAND,
		events: [],
		errors: ["invalid_cursor", "invalid_expand"],
		examples: [
			{
				title: "Top level",
				response: { status: 200, body: { data: [EX_FOLDER], nextCursor: null } },
			},
			{
				title: "Subfolders with their paths and counts",
				query: { parent: EX_FOLDER.id, expand: "path,counts" },
				response: {
					status: 200,
					body: {
						data: [
							{
								...EX_SUBFOLDER,
								path: EX_SUB_PATH,
								counts: { folders: 0, videos: 61, cuts: 0, rawClips: 61, openComments: 0 },
							},
						],
						nextCursor: null,
					},
				},
			},
		],
	},
	{
		id: "folders.create",
		method: "POST",
		path: "/folders",
		scope: "folders:write",
		access: "filtered",
		minRole: "member",
		summary: "Create a folder",
		description:
			"Creates a folder at the top level, or inside `parentId`. Names need not be unique. A key limited to some folders can only create inside them (403 outside_key_constraints at the top level or elsewhere). Returns the folder (201); add videos with POST /videos { folderId }. Emits folder.created.",
		body: createFolderBody,
		response: folderResponse,
		status: 201,
		bodyRules: { folders: [{ field: "parentId", absentIsTopLevel: true, action: "create a folder" }] },
		events: ["folder.created"],
		errors: ["invalid_parent", "forbidden", "outside_key_constraints"],
		examples: [
			{
				body: { name: EX_SUBFOLDER.name, parentId: EX_FOLDER.id },
				response: { status: 201, body: { folder: EX_SUBFOLDER } },
			},
			{
				title: "A parent that doesn't exist",
				body: { name: "Day 3", parentId: "f_missing" },
				response: { status: 400, body: exError("invalid_parent", "The parent folder doesn't exist.") },
			},
		],
	},
	{
		id: "folders.get",
		method: "GET",
		path: "/folders/:folderId",
		scope: "folders:read",
		access: "path",
		summary: "Get a folder, optionally with its path, subfolders, videos, counts and storage",
		description:
			"Returns one folder. `expand=` inlines related data in the same call: path (breadcrumbs, root first), children (direct subfolders by name, up to 200), videos (the head of each stack directly in the folder, newest first, up to 200), counts (direct subfolders, stacks, cuts, raw clips, open comments) and storage (bytes of every file in this folder and below). Inlined lists report truncated when there is more; page through GET /folders?parent=<id> or GET /videos?folder=<id> then. For the whole subtree at once use GET /folders/:folderId/tree. The response carries an etag for If-Match on PATCH.",
		params: folderParams,
		query: lazySchema(() => z.object({ expand: expandParam(FOLDER_GET_EXPAND) })),
		response: lazySchema(() => z.object({ folder: folderExpandedSchema })),
		status: 200,
		expand: FOLDER_GET_EXPAND,
		events: [],
		errors: ["not_found", "invalid_expand"],
		examples: [
			{
				params: { folderId: EX_FOLDER.id },
				response: { status: 200, body: { folder: EX_FOLDER } },
			},
			{
				title: "Everything at once",
				params: { folderId: EX_FOLDER.id },
				query: { expand: "path,children,videos,counts,storage" },
				response: {
					status: 200,
					body: {
						folder: {
							...EX_FOLDER,
							path: EX_PATH,
							children: { data: [EX_SUBFOLDER], truncated: false },
							videos: { data: [EX_VIDEO], truncated: false },
							counts: EX_COUNTS,
							storage: EX_STORAGE,
						},
					},
				},
			},
			{
				title: "Missing, or outside the key's folders",
				params: { folderId: "f_missing" },
				response: { status: 404, body: exError("not_found", "Folder not found.") },
			},
		],
	},
	{
		id: "folders.tree",
		method: "GET",
		path: "/folders/:folderId/tree",
		scope: "folders:read",
		access: "path",
		summary: "Get a folder's whole subtree: every folder and stack head below it",
		description:
			"Returns the folder, every folder below it (with depth, 1 for direct subfolders; parents before children, then by name) and a summary of the head of every stack in the subtree, the folder itself included (newest first). One call instead of walking GET /folders level by level. Capped at 2000 folders and 5000 videos; truncated is true when the subtree is larger (then narrow down with GET /folders?ancestor= and GET /videos?ancestor=). Videos of kinds the key can't see are left out.",
		params: folderParams,
		response: folderTreeSchema,
		status: 200,
		events: [],
		errors: ["not_found"],
		examples: [
			{
				params: { folderId: EX_FOLDER.id },
				response: {
					status: 200,
					body: {
						folder: EX_FOLDER,
						folders: [
							{ ...EX_SUBFOLDER, depth: 1 },
							{ ...EX_SUB_FOLDER_2, depth: 1 },
						],
						videos: [summary(EX_VIDEO), summary(EX_RAW)],
						truncated: false,
					},
				},
			},
		],
	},
	{
		id: "folders.update",
		method: "PATCH",
		path: "/folders/:folderId",
		scope: "folders:write",
		access: "path",
		minRole: "member",
		summary: "Rename, describe or move a folder",
		description:
			"Changes a folder's name or description, or moves it (with everything inside) under `parentId` (null moves it to the top level). A folder can't move into its own subtree (409 cycle). Send If-Match with the folder's etag to avoid overwriting a concurrent change (412 precondition_failed). A key limited to some folders can only move a folder within them. Emits folder.updated with previous (name, description, parentId).",
		params: folderParams,
		body: updateFolderBody,
		response: folderResponse,
		status: 200,
		ifMatch: true,
		bodyRules: { folders: [{ field: "parentId", action: "move a folder" }] },
		events: ["folder.updated"],
		errors: ["not_found", "invalid_parent", "cycle", "precondition_failed", "outside_key_constraints"],
		examples: [
			{
				params: { folderId: EX_SUBFOLDER.id },
				headers: { "if-match": EX_SUBFOLDER.etag },
				body: { name: "Day 1 selects" },
				response: {
					status: 200,
					body: { folder: { ...EX_SUBFOLDER, name: "Day 1 selects", updatedAt: T0, etag: String(T0) } },
				},
			},
			{
				title: "Moving a folder into its own subfolder",
				params: { folderId: EX_FOLDER.id },
				body: { parentId: EX_SUBFOLDER.id },
				response: { status: 409, body: exError("cycle", "A folder can't move inside itself.") },
			},
		],
	},
	{
		id: "folders.delete",
		method: "DELETE",
		path: "/folders/:folderId",
		scope: "folders:delete",
		access: "path",
		minRole: "member",
		summary: "Delete a folder and everything in it",
		description:
			"Deletes the folder, every folder below it, and every video (all versions and variants), comment and file in them. Recover the entire group from Recently deleted for 30 days. Call with dryRun=true first to get the ids, counts and bytes it would remove (removes.folders counts the folder itself). A key limited to some video kinds can't delete a folder holding videos of other kinds (403 outside_key_constraints). Emits folder.deleted, filed under the parent folder, with previous (the folder and its videoIds).",
		params: folderParams,
		query: lazySchema(() => z.object({ ...dryRunQuery })),
		response: deleteResultSchema,
		status: 200,
		dryRun: true,
		events: ["folder.deleted"],
		errors: ["not_found", "outside_key_constraints"],
		examples: [
			{
				title: "Dry run",
				params: { folderId: EX_SUBFOLDER.id },
				query: { dryRun: true },
				response: {
					status: 200,
					body: {
						id: EX_SUBFOLDER.id,
						dryRun: true,
						deleted: false,
						removes: { folders: 1, videos: 1, comments: 0, files: 2, bytes: 1_468_006_400 },
						folderIds: [EX_SUBFOLDER.id],
						videoIds: [EX_RAW.id],
						commentIds: [],
					},
				},
			},
			{
				params: { folderId: EX_SUBFOLDER.id },
				response: {
					status: 200,
					body: {
						id: EX_SUBFOLDER.id,
						dryRun: false,
						deleted: true,
						removes: { folders: 1, videos: 1, comments: 0, files: 2, bytes: 1_468_006_400 },
						folderIds: [EX_SUBFOLDER.id],
						videoIds: [EX_RAW.id],
						commentIds: [],
					},
				},
			},
		],
	},
	{
		id: "search.query",
		method: "GET",
		path: "/search",
		scope: "folders:read",
		access: "filtered",
		summary: "Search folders, videos, comments, transcripts, and footage by picture, speech or tags",
		description:
			'Finds `q` (case-insensitive substring) in folder names and descriptions, video titles and descriptions, comment text and spoken words in transcripts. Results come grouped by type in a fixed order (folders, videos, comments, transcripts), each hit with its folder path; comment and transcript hits carry `t`, seconds into the video, and a snippet around the match. `types` narrows the kinds of hit; by default you get every type your scopes allow (videos need videos:read, comments need comments:read, transcripts need media:read; asking for one you lack is 403 insufficient_scope). Filter with `folder` (directly in it), `ancestor` (it and everything below) and `kind` (raw or cut: applies to every hit tied to a video, so video, comment, transcript, frame, speech and shot hits; `kind=raw` with `types=frames` finds footage only). Video and transcript hits are stack heads only unless latestOnly=false. Transcripts are searchable once fetched (GET /videos/:id/transcript) or indexed. Media search, only when `types` names it (media:read): frames finds what is in the picture ("night shots of the carousel"), speech finds what is said by meaning rather than exact words, and shots finds shots by their tags and the people tagged in them (PATCH /shots/:shotId/tags; "Ryan"; GET /shots/:shotId reads one back). Those hits are time ranges in a clip, best first, merged where they touch: `videoId`, `t` to `end` in seconds, `score`, `source` (visual, speech, tag or person), `thumbnailUrl` and, for shots, `shotId`. Videos are indexed automatically once playable (GET /videos/:id/index). Paged: pass nextCursor back as cursor.',
		query: lazySchema(() =>
			z.object({
				q: z.string().trim().min(1).max(200).describe("Text to find, 1 to 200 characters."),
				types: enumListParam(SEARCH_TYPES, "Result types"),
				folder: z.string().min(1).optional().describe("Only results directly in this folder."),
				ancestor: z.string().min(1).optional().describe("Only results in this folder or anywhere below it."),
				kind: enumListParam(
					VIDEO_KINDS,
					"Only videos of these kinds, and hits in them (comments, transcripts, frames, speech, shots)",
				),
				latestOnly: boolParam
					.optional()
					.describe(
						"Video and transcript hits from stack heads only. Default true; false searches every version.",
					),
				view: z
					.enum(["full", "compact"])
					.optional()
					.describe(
						"full (default) inlines each hit's folder, video and comment objects. compact, for agents and scripts: no objects, the path cut to the folder the hit is in, plus the video's kind and (for comment and transcript hits) videoId.",
					),
				...pageQuery,
			}),
		),
		response: lazySchema(() => listOf(searchHitSchema)),
		status: 200,
		events: [],
		errors: ["insufficient_scope", "invalid_cursor"],
		examples: [
			{
				query: { q: "logo" },
				response: {
					status: 200,
					body: {
						data: [
							{
								type: "video",
								id: EX_VIDEO.id,
								title: EX_VIDEO.title,
								snippet: null,
								t: null,
								path: EX_PATH,
								video: summary(EX_VIDEO),
							},
							{
								type: "comment",
								id: EX_COMMENT.id,
								title: EX_VIDEO.title,
								snippet: EX_COMMENT.text,
								t: EX_COMMENT.timestampSeconds,
								path: EX_PATH,
								comment: EX_COMMENT,
								video: summary(EX_VIDEO),
							},
							{
								type: "transcript",
								id: EX_VIDEO.id,
								title: EX_VIDEO.title,
								snippet: "…and the new logo lands right on the beat…",
								t: 63.2,
								path: EX_PATH,
								video: summary(EX_VIDEO),
							},
						],
						nextCursor: null,
					},
				},
			},
			{
				title: "Folders only, inside one folder",
				query: { q: "day", types: "folders", ancestor: EX_FOLDER.id },
				response: {
					status: 200,
					body: {
						data: [
							{
								type: "folder",
								id: EX_SUBFOLDER.id,
								title: EX_SUBFOLDER.name,
								snippet: null,
								t: null,
								path: EX_SUB_PATH,
								folder: EX_SUBFOLDER,
							},
						],
						nextCursor: null,
					},
				},
			},
			{
				title: "Footage by what's in the picture and who's tagged",
				query: { q: "Ryan at the carousel at night", types: "frames,shots" },
				response: {
					status: 200,
					body: {
						data: [
							{
								type: "frame",
								id: EX_RAW.id,
								videoId: EX_RAW.id,
								title: EX_RAW.title,
								snippet: "a carousel, an amusement park",
								t: 12.4,
								end: 31.02,
								score: 0.681,
								source: "visual",
								thumbnailUrl:
									"https://image.mux.com/a4nOgmxGWg6gULfcBbAa00gXyfcwPnAFldF8RdsNyk8M/thumbnail.jpg?token=eyJhbGciOiJSUzI1NiJ9.t…",
								shotId: "sh_9f2c",
								path: EX_SUB_PATH,
								video: summary(EX_RAW),
							},
							{
								type: "shot",
								id: EX_RAW.id,
								videoId: EX_RAW.id,
								title: EX_RAW.title,
								snippet: "Ryan",
								t: 0,
								end: 31.02,
								score: 1,
								source: "person",
								thumbnailUrl: null,
								shotId: "sh_9f2c",
								path: EX_SUB_PATH,
								video: summary(EX_RAW),
							},
						],
						nextCursor: null,
					},
				},
			},
		],
	},
] as const satisfies readonly Operation[];
