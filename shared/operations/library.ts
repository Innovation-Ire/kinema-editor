import { z } from "zod";
import { transcriptSchema } from "../contract.ts";
import { lazySchema } from "../lazy.ts";
import type { Operation } from "../operations.ts";

const trashItem = lazySchema(() =>
	z.object({
		id: z.string(),
		rootId: z.string(),
		name: z.string(),
		kind: z.enum(["folder", "stack", "video", "photo"]),
		deletedAt: z.number(),
		expiresAt: z.number(),
		deletedBy: z.string(),
		videos: z.number(),
		folders: z.number(),
	}),
);
export type TrashItem = z.infer<typeof trashItem>;
export const fieldBody = lazySchema(() =>
	z.object({
		name: z.string().trim().min(1).max(64).describe("Unique field name for this team."),
		type: z
			.enum(["text", "number", "date", "person", "choice", "rating"])
			.describe("Value type. Dates use YYYY-MM-DD, people use member ids and ratings use 1 through 5."),
		options: z
			.array(z.string().trim().min(1).max(80))
			.max(40)
			.describe("Allowed labels for a choice field. Empty for other field types."),
	}),
);
const field = lazySchema(() => fieldBody.extend({ id: z.string() }));
export type MetadataField = z.infer<typeof field>;
export const transcriptEditBody = lazySchema(() =>
	z.object({
		revision: z
			.string()
			.max(100)
			.nullable()
			.describe("Revision from the last read, or null before the first edit."),
		language: z.string().trim().min(1).max(35).nullable().describe("Language code, or null if unknown."),
		cues: z
			.array(
				z.object({
					start: z.number().nonnegative(),
					end: z.number().positive(),
					text: z.string().trim().min(1).max(4000),
					speaker: z.string().trim().min(1).max(100).optional(),
				}),
			)
			.min(1)
			.max(20000)
			.describe(
				"Complete ordered cues, including start and end in seconds, text and an optional speaker. Up to 700 KB.",
			),
	}),
);
const exampleField = { name: "Editor", type: "person", options: [] };
const exampleCue = { start: 0, end: 2, text: "Take two.", speaker: "Sam" };
export const LIBRARY_OPERATIONS = [
	{
		id: "trash.list",
		method: "GET",
		path: "/trash",
		scope: "videos:read",
		access: "refused",
		minRole: "member",
		summary: "List recently deleted items",
		description:
			"Lists recoverable deletions, newest first. Each folder or stack restores as one group for 30 days.",
		status: 200,
		response: lazySchema(() => z.object({ data: z.array(trashItem) })),
		events: [],
		examples: [{ response: { status: 200, body: { data: [] } } }],
	},
	{
		id: "trash.restore",
		method: "POST",
		path: "/trash/:trashId/restore",
		scope: "videos:write",
		access: "refused",
		minRole: "member",
		summary: "Restore a deleted item",
		description:
			"Use the deletion id from trash.list. Restores the entire group, including files and discussions. A missing parent puts a folder at the top level and loose footage in Recovered.",
		params: lazySchema(() =>
			z.object({ trashId: z.string().describe("Deletion id returned by GET /trash.") }),
		),
		status: 200,
		response: lazySchema(() => z.object({ restored: z.string() })),
		events: [],
		examples: [{ params: { trashId: "t_1" }, response: { status: 200, body: { restored: "v_1" } } }],
	},
	{
		id: "metadata.list",
		method: "GET",
		path: "/metadata-fields",
		scope: "videos:read",
		access: "filtered",
		summary: "List custom metadata fields",
		description:
			"Field definitions for the team. Values on a video are keyed by field id. A person value is a member id.",
		status: 200,
		response: lazySchema(() => z.object({ data: z.array(field) })),
		events: [],
		examples: [{ response: { status: 200, body: { data: [] } } }],
	},
	{
		id: "metadata.create",
		method: "POST",
		path: "/metadata-fields",
		scope: "videos:write",
		access: "refused",
		minRole: "member",
		summary: "Define a custom metadata field",
		description:
			"Create a reusable team field. Supply unique options for a choice field and an empty list for other types. Set values through PATCH /videos/:videoId.",
		body: fieldBody,
		status: 201,
		response: lazySchema(() => z.object({ field })),
		events: [],
		examples: [
			{ body: exampleField, response: { status: 201, body: { field: { ...exampleField, id: "mf_1" } } } },
		],
	},
	{
		id: "media.edit_transcript",
		method: "PUT",
		path: "/videos/:videoId/transcript",
		scope: "videos:write",
		access: "path",
		minRole: "member",
		summary: "Save a corrected transcript",
		description:
			"Replace the full timed transcript, optionally labeling speakers. Send the current revision or null for generated captions. A concurrent edit returns 409. Updates caption exports and search.",
		params: lazySchema(() => z.object({ videoId: z.string().describe("Video version to correct.") })),
		body: transcriptEditBody,
		status: 200,
		response: transcriptSchema,
		events: ["video.updated"],
		examples: [
			{
				params: { videoId: "v_1" },
				body: { revision: null, language: "en", cues: [exampleCue] },
				response: {
					status: 200,
					body: {
						revision: "r1",
						language: "en",
						status: "ready",
						cues: [exampleCue],
						text: "Sam: Take two.",
					},
				},
			},
		],
	},
] as const satisfies readonly Operation[];
