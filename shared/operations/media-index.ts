// Registry entries and schemas for the media index: the shots of a video
// (Mux shot detection) with their tags and person tags, and the indexing
// status behind visual and spoken search (GET /search types=frames,speech,shots,
// in shared/operations/folders.ts). Routes: apps/worker/api/media-index.ts; the
// pipeline: apps/worker/media/index.

import { z } from "zod";
import { epochMs, listOf } from "../contract.ts";
import { lazySchema } from "../lazy.ts";
import type { Operation } from "../operations.ts";
import { pageQuery } from "../query.ts";
import { EX_VIDEO, exError, T0 } from "./examples.ts";

// ---------------------------------------------------------------------------
// States and limits shared by the Worker and the docs

/** A step's state: not started, waiting on Mux, finished, nothing to index, or failed. */
export const INDEX_STEP_STATES = ["pending", "waiting", "done", "unavailable", "failed"] as const;
export type IndexStepState = (typeof INDEX_STEP_STATES)[number];

/** A run: queued, running, ready (every step finished), partial (some step gave up), failed. */
export const INDEX_RUN_STATES = ["queued", "running", "ready", "partial", "failed"] as const;
export type IndexRunState = (typeof INDEX_RUN_STATES)[number];

/** Manual tags and person tags per shot, each. */
export const MAX_SHOT_TAGS = 30;
export const MAX_TAG_LENGTH = 60;

// ---------------------------------------------------------------------------
// Schemas

const seconds = lazySchema(() => z.number());

const tagList = lazySchema(() =>
	z
		.array(z.string().trim().min(1).max(MAX_TAG_LENGTH))
		.max(MAX_SHOT_TAGS)
		.transform((tags) => {
			// Case-insensitive de-duplication, first spelling wins.
			const seen = new Set<string>();
			return tags.filter((t) => {
				const key = t.toLowerCase();
				if (seen.has(key)) return false;
				seen.add(key);
				return true;
			});
		}),
);

export const shotSchema = lazySchema(() =>
	z
		.object({
			id: z.string(),
			videoId: z.string(),
			index: z.number().int().describe("0-based position in the video."),
			start: seconds.describe("Seconds into the video."),
			end: seconds.describe("Seconds into the video (the next shot's start, or the duration)."),
			thumbnailUrl: z
				.string()
				.nullable()
				.describe("Signed still of the shot's indexed frame (JPEG, 640 wide), valid 6 hours; null if none."),
			previewUrl: z
				.string()
				.nullable()
				.describe(
					"Mux's contact sheet of the shot: one tile per second (WebP grid), signed by Mux; null if none.",
				),
			tags: z.array(z.string()).describe("Tags people set (PATCH /shots/:shotId)."),
			people: z.array(z.string()).describe("People in the shot, tagged by hand and searchable by name."),
			autoTags: z
				.array(z.string())
				.describe("Suggested from a fixed label list by image similarity, best first. Hints, not facts."),
			updatedAt: epochMs,
			etag: z.string().describe("Send in If-Match to make a tag edit conditional."),
		})
		.meta({ id: "Shot" }),
);
export type Shot = z.infer<typeof shotSchema>;

const stepState = lazySchema(() => z.enum(INDEX_STEP_STATES));

export const mediaIndexSchema = lazySchema(() =>
	z
		.object({
			videoId: z.string(),
			status: z
				.enum(["not_indexed", ...INDEX_RUN_STATES])
				.describe("not_indexed, queued, running, ready, partial (a step gave up waiting) or failed."),
			indexVersion: z.number().int().nullable().describe("Pipeline version the index was built with."),
			currentIndexVersion: z
				.number()
				.int()
				.describe("The pipeline's current version; older indexes are rebuilt."),
			steps: z.object({
				shots: stepState.describe("Mux shot detection."),
				frames: stepState.describe("Sampled frames, embedded for visual search and tagged."),
				transcript: stepState.describe("30-second transcript chunks, embedded for spoken search."),
			}),
			counts: z.object({
				shots: z.number().int(),
				frames: z.number().int(),
				transcriptChunks: z.number().int(),
			}),
			error: z.string().nullable(),
			queuedAt: epochMs.nullable(),
			startedAt: epochMs.nullable(),
			completedAt: epochMs.nullable(),
		})
		.meta({ id: "MediaIndex" }),
);
export type MediaIndex = z.infer<typeof mediaIndexSchema>;

export const updateShotBody = lazySchema(() =>
	z
		.object({
			tags: tagList
				.optional()
				.describe(`Replaces the shot's tags (up to ${MAX_SHOT_TAGS}, ${MAX_TAG_LENGTH} characters each).`),
			people: tagList
				.optional()
				.describe(`Replaces the people tagged in the shot, by name (up to ${MAX_SHOT_TAGS}).`),
		})
		.refine((b) => b.tags !== undefined || b.people !== undefined, { message: "Give tags, people or both." }),
);

const tagChanges = (what: string) =>
	z
		.array(z.string().trim().min(1).max(MAX_TAG_LENGTH))
		.max(MAX_SHOT_TAGS)
		.optional()
		.describe(`${what} (matched ignoring case; up to ${MAX_SHOT_TAGS}).`);

export const editShotTagsBody = lazySchema(() =>
	z
		.object({
			addTags: tagChanges("Tags to add; ones the shot already has stay as they are"),
			removeTags: tagChanges("Tags to remove; ones the shot doesn't have are ignored"),
			addPeople: tagChanges("People to tag; ones already tagged stay as they are"),
			removePeople: tagChanges("People to untag; ones not tagged are ignored"),
		})
		.refine((b) => Object.values(b).some((list) => list && list.length > 0), {
			message: "Give at least one of addTags, removeTags, addPeople or removePeople.",
		}),
);
export type EditShotTagsBody = z.infer<typeof editShotTagsBody>;

export const reindexBody = lazySchema(() =>
	z
		.object({
			requestShots: z
				.boolean()
				.default(true)
				.describe(
					"Ask Mux for shot detection if the video has none yet ($0.001 per minute of video). Default true.",
				),
		})
		.default({ requestShots: true }),
);

// ---------------------------------------------------------------------------
// Examples

const EX_PLAYBACK_ID = "a4nOgmxGWg6gULfcBbAa00gXyfcwPnAFldF8RdsNyk8M";
const EX_SHOT: Shot = {
	id: "sh_9f2c",
	videoId: EX_VIDEO.id,
	index: 3,
	start: 41.2,
	end: 58.9,
	thumbnailUrl: `https://image.mux.com/${EX_PLAYBACK_ID}/thumbnail.jpg?token=eyJhbGciOiJSUzI1NiJ9.t…`,
	previewUrl: "https://artifacts.mux.com/a/9fv9699SNXFUwEqC/shot_3.webp?skid=default&signature=…",
	tags: ["hero shot"],
	people: ["Ryan"],
	autoTags: ["a carousel", "an amusement park"],
	updatedAt: T0,
	etag: String(T0),
};
const EX_INDEX: MediaIndex = {
	videoId: EX_VIDEO.id,
	status: "ready",
	indexVersion: 1,
	currentIndexVersion: 1,
	steps: { shots: "done", frames: "done", transcript: "done" },
	counts: { shots: 14, frames: 31, transcriptChunks: 9 },
	error: null,
	queuedAt: T0 - 600_000,
	startedAt: T0 - 590_000,
	completedAt: T0 - 540_000,
};

const videoParams = lazySchema(() => z.object({ videoId: z.string().min(1).describe("The video's id.") }));
const shotParams = lazySchema(() =>
	z.object({ shotId: z.string().min(1).describe("The shot's id (Shot.id).") }),
);

// ---------------------------------------------------------------------------

export const MEDIA_INDEX_OPERATIONS = [
	{
		id: "shots.list",
		method: "GET",
		path: "/videos/:videoId/shots",
		scope: "media:read",
		access: "path",
		summary: "List a video's shots with preview images and tags",
		description:
			"The video's shots from Mux shot detection, in order: start and end in seconds, a signed still of each shot, Mux's contact sheet of it (one tile per second), the tags and people set by hand, and suggested autoTags. An empty list while indexing hasn't detected shots yet (GET /videos/:videoId/index says why). One shot by id: GET /shots/:shotId. To add or remove tags and people use PATCH /shots/:shotId/tags (or PATCH /shots/:shotId to replace the lists); to find shots across videos use GET /search with types=shots (tags and people by name) or types=frames (what's in the picture).",
		params: videoParams,
		query: lazySchema(() => z.object(pageQuery)),
		status: 200,
		response: lazySchema(() => listOf(shotSchema)),
		events: [],
		examples: [
			{
				params: { videoId: EX_VIDEO.id },
				response: { status: 200, body: { data: [EX_SHOT], nextCursor: null } },
			},
		],
	},
	{
		id: "shots.get",
		method: "GET",
		path: "/shots/:shotId",
		scope: "media:read",
		access: "path",
		summary: "Get one shot with its preview images and tags",
		description:
			"One shot by id (a search hit's shotId, or Shot.id from GET /videos/:videoId/shots): its range in seconds, a signed still, Mux's contact sheet, tags, people, autoTags and the etag to send in If-Match. Use it to read a shot back before or after tagging it instead of paging through the video's shot list. 404 when the shot doesn't exist or its video is outside the key's folders or kinds.",
		params: shotParams,
		status: 200,
		response: lazySchema(() => z.object({ shot: shotSchema })),
		events: [],
		examples: [{ params: { shotId: EX_SHOT.id }, response: { status: 200, body: { shot: EX_SHOT } } }],
	},
	{
		id: "shots.edit_tags",
		method: "PATCH",
		path: "/shots/:shotId/tags",
		scope: "videos:write",
		access: "path",
		minRole: "member",
		summary: "Add or remove a shot's tags and people",
		description: `Changes the shot's tags and people by difference, so two agents tagging the same shot at once don't overwrite each other: addTags and addPeople append names the shot doesn't have yet (ignoring case), removeTags and removePeople drop names it has (unknown ones are ignored). Removes apply before adds. Use this rather than PATCH /shots/:shotId (which replaces whole lists) unless you mean to replace. At most ${MAX_SHOT_TAGS} tags and ${MAX_SHOT_TAGS} people per shot afterwards (400 invalid_body past that). If-Match with the shot's etag makes it conditional (412 when stale). A call that changes nothing returns the shot as it is and emits nothing; otherwise it emits video.shot.updated with data.shot and data.previous.`,
		params: shotParams,
		body: editShotTagsBody,
		status: 200,
		response: lazySchema(() => z.object({ shot: shotSchema })),
		ifMatch: true,
		events: ["video.shot.updated"],
		errors: ["not_found", "precondition_failed"],
		examples: [
			{
				params: { shotId: EX_SHOT.id },
				body: { addPeople: ["Ryan"], removeTags: ["wide"] },
				response: { status: 200, body: { shot: EX_SHOT } },
			},
		],
	},
	{
		id: "shots.update",
		method: "PATCH",
		path: "/shots/:shotId",
		scope: "videos:write",
		access: "path",
		minRole: "member",
		summary: "Set a shot's tags and the people in it",
		description: `Replaces the shot's tags and/or people (each a list of up to ${MAX_SHOT_TAGS} names; duplicates are dropped ignoring case); a list you leave out is untouched. To add or remove a few names without resending the lists, use PATCH /shots/:shotId/tags. No model knows who "Ryan" is, so people are tagged by hand; GET /search?types=shots&q=Ryan then finds every shot tagged with that name. Tags survive re-indexing: a re-encoded video's new shots inherit them from the old shot they overlap most. Honours If-Match with the shot's etag. Emits video.shot.updated.`,
		params: shotParams,
		body: updateShotBody,
		status: 200,
		response: lazySchema(() => z.object({ shot: shotSchema })),
		ifMatch: true,
		events: ["video.shot.updated"],
		examples: [
			{
				params: { shotId: EX_SHOT.id },
				body: { people: ["Ryan"], tags: ["hero shot"] },
				response: { status: 200, body: { shot: EX_SHOT } },
			},
		],
	},
	{
		id: "media.index_status",
		method: "GET",
		path: "/videos/:videoId/index",
		scope: "media:read",
		access: "path",
		summary: "Get the video's search index status",
		description:
			"Whether the video is indexed for visual and spoken search, step by step: shots (Mux shot detection), frames (sampled stills, embedded and tagged) and transcript (30-second chunks of the captions, embedded). A step is waiting while Mux is still generating shots or captions, and unavailable when there is nothing to index (no audio, or shot detection not requested). Indexing starts by itself when a video becomes playable; POST /videos/:videoId/index rebuilds it.",
		params: videoParams,
		status: 200,
		response: lazySchema(() => z.object({ index: mediaIndexSchema })),
		events: [],
		examples: [
			{ params: { videoId: EX_VIDEO.id }, response: { status: 200, body: { index: EX_INDEX } } },
			{
				title: "Waiting for captions",
				params: { videoId: EX_VIDEO.id },
				response: {
					status: 200,
					body: {
						index: {
							...EX_INDEX,
							status: "running",
							steps: { shots: "done", frames: "done", transcript: "waiting" },
							counts: { shots: 14, frames: 31, transcriptChunks: 0 },
							completedAt: null,
						},
					},
				},
			},
		],
	},
	{
		id: "media.reindex",
		method: "POST",
		path: "/videos/:videoId/index",
		scope: "media:process",
		access: "path",
		minRole: "member",
		summary: "Rebuild the video's search index",
		description:
			"Queues a fresh index of the video: shots, frames, tags and transcript chunks are rebuilt and the previous vectors deleted once the new ones are in. Manual tags and people are kept. With requestShots (default true) a video that never had shot detection gets it from Mux ($0.001 per minute). Indexing normally starts by itself; use this after a failure or for videos from before search existed. Answers 202 with the queued status; poll GET /videos/:videoId/index. 409 not_ready until the video is playable.",
		params: videoParams,
		body: reindexBody,
		status: 202,
		response: lazySchema(() => z.object({ index: mediaIndexSchema })),
		events: [],
		errors: ["not_ready"],
		examples: [
			{
				params: { videoId: EX_VIDEO.id },
				body: { requestShots: true },
				response: {
					status: 202,
					body: {
						index: {
							...EX_INDEX,
							status: "queued",
							steps: { shots: "pending", frames: "pending", transcript: "pending" },
							counts: { shots: 0, frames: 0, transcriptChunks: 0 },
							queuedAt: T0,
							startedAt: null,
							completedAt: null,
						},
					},
				},
			},
			{
				title: "Not playable yet",
				params: { videoId: EX_VIDEO.id },
				response: { status: 409, body: exError("not_ready", "This video isn't ready yet.") },
			},
		],
	},
] as const satisfies readonly Operation[];
