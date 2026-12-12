// Composite MCP tools: the few calls an agent makes most, each answering a
// whole question in one round trip (what's here, show me this video, what did
// reviewers say). They only combine /api calls made as the caller, so they
// can never see or do more than the generated per-operation tools.
import type { CallToolResult, ImageContent, McpServer, ToolAnnotations } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type Annotation, toSvg } from "#shared/annotations.ts";
import type { Scope } from "#shared/api.ts";
import {
	type Comment,
	type CommentExpanded,
	type FolderExpanded,
	type FrameResponse,
	type FramesResponse,
	type ListResponse,
	MAX_PUT_UPLOAD_BYTES,
	PART_SIZE_BYTES,
	type SearchHit,
	type Team,
	type TranscriptCue,
	type TranscriptResponse,
	type User,
	type Video,
	type VideoExpanded,
	type VideoSummary,
} from "#shared/contract.ts";
import { lazySchema } from "#shared/lazy.ts";
import { formatDuration } from "#shared/timecode.ts";
import { timedFetch } from "../timing.ts";
import { apiErrorResult, type ToolContext, textResult } from "./context.ts";
import { describeApiError } from "./internal-api.ts";

// ---------------------------------------------------------------------------
// Formatting helpers

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
const path = (crumbs: readonly { name: string }[]) => crumbs.map((b) => b.name).join(" / ");
const enc = encodeURIComponent;

function videoSummary(v: Video) {
	return {
		id: v.id,
		title: v.title,
		kind: v.kind,
		folderId: v.folderId,
		status: v.status,
		workflowStatus: v.workflowStatus,
		stackId: v.stackId,
		versionNumber: v.versionNumber,
		variant: v.variant,
		isHead: v.isHead,
		durationSeconds: v.durationSeconds,
		size: v.width && v.height ? `${v.width}x${v.height}` : null,
		frameRate: v.frameRate,
		resolutionTier: v.resolutionTier,
		commentCount: v.commentCount,
		unresolvedCommentCount: v.unresolvedCommentCount,
		uploadedBy: v.uploadedBy.name,
		updatedAt: iso(v.updatedAt),
		...(v.description ? { description: v.description } : {}),
		...(v.errorMessage ? { errorMessage: v.errorMessage } : {}),
	};
}

/** "[1:15] words" per cue. */
function cueLines(cues: TranscriptCue[]): string {
	return cues.map((cue) => `[${formatDuration(cue.start)}] ${cue.text.trim()}`).join("\n");
}

const MAX_TRANSCRIPT_CHARS = 40_000;

function trimTranscript(text: string, notes: string[]): string {
	if (text.length <= MAX_TRANSCRIPT_CHARS) return text;
	notes.push(
		`Transcript cut to ${MAX_TRANSCRIPT_CHARS} characters; call api media.transcript for all of it.`,
	);
	return `${text.slice(0, MAX_TRANSCRIPT_CHARS)}\n…`;
}

function evenlyPick<T>(items: T[], count: number): T[] {
	if (items.length <= count) return items;
	return Array.from(
		{ length: count },
		(_, i) => items[Math.round((i * (items.length - 1)) / (count - 1))] as T,
	);
}

// ---------------------------------------------------------------------------
// Images: fetched in the Worker so multimodal clients actually see the frames.

/** Frames are requested at this width: enough for a model, small for the context window. */
export const AGENT_FRAME_WIDTH = 640;
const MAX_IMAGES = 6;
const MAX_IMAGE_BYTES = 1_500_000;
const IMAGE_TIMEOUT_MS = 8_000;

function toBase64(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	}
	return btoa(binary);
}

async function fetchImage(url: string): Promise<ImageContent | null> {
	try {
		const res = await timedFetch("mux", url, { signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS) });
		const mimeType = (res.headers.get("content-type") ?? "").split(";")[0]?.trim() ?? "";
		if (!res.ok || !mimeType.startsWith("image/")) {
			await res.body?.cancel();
			return null;
		}
		const bytes = new Uint8Array(await res.arrayBuffer());
		if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_BYTES) return null;
		return { type: "image", data: toBase64(bytes), mimeType };
	} catch {
		return null;
	}
}

/** Up to six frames as image content, preceded by a caption naming their times. */
async function frameImages(frames: FrameResponse[], notes: string[]): Promise<CallToolResult["content"]> {
	const picked = evenlyPick(frames, MAX_IMAGES);
	const images = await Promise.all(picked.map((f) => fetchImage(f.url)));
	const shown = picked.filter((_, i) => images[i]);
	if (shown.length < picked.length)
		notes.push(`${picked.length - shown.length} frame image(s) couldn't be fetched.`);
	if (shown.length === 0) return [];
	return [
		{
			type: "text",
			text: `Frames below, in order, at ${shown.map((f) => formatDuration(f.timeSeconds)).join(", ")}.`,
		},
		...images.filter((image): image is ImageContent => image !== null),
	];
}

// ---------------------------------------------------------------------------
// Tool definitions

type AgentTool = {
	name: string;
	title: string;
	description: string;
	/** Registered only when the caller has every one of these scopes. */
	requires: Scope[];
	inputSchema: z.ZodObject;
	annotations: ToolAnnotations;
	run: (context: ToolContext, args: unknown) => Promise<CallToolResult>;
	/** The GET run makes first, from the arguments alone (before validation), or null: /mcp sends it first to authenticate. */
	firstGet: (args: unknown) => { path: string } | null;
};

function defineTool<S extends z.ZodObject>(tool: {
	name: string;
	title: string;
	description: string;
	requires: Scope[];
	inputSchema: S;
	readOnly: boolean;
	run: (context: ToolContext, args: z.output<S>) => Promise<CallToolResult>;
	/** When run starts with one GET and nothing else, that GET (apps/worker/mcp/routes.ts folds the key read into it). */
	firstGet?: (args: z.output<S>) => { path: string };
}): AgentTool {
	const { firstGet } = tool;
	return {
		name: tool.name,
		title: tool.title,
		description: tool.description,
		requires: tool.requires,
		inputSchema: tool.inputSchema,
		annotations: {
			title: tool.title,
			readOnlyHint: tool.readOnly,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		},
		run: (context, args) => tool.run(context, args as z.output<S>),
		firstGet: (args) => {
			if (!firstGet) return null;
			const parsed = tool.inputSchema.safeParse(args ?? {});
			return parsed.success ? firstGet(parsed.data) : null;
		},
	};
}

const VIDEO_ID = lazySchema(() =>
	z
		.string()
		.min(1)
		.describe(
			"Video id. Every version and variant of a cut has its own id; a stack's head is the current one.",
		),
);
const OVERVIEW_FOLDER_LIMIT = 50;
const OVERVIEW_MEMBER_LIMIT = 50;

const kinemaOverview = defineTool({
	name: "kinema_overview",
	title: "Overview of the team",
	description:
		"Start here. Returns who you are and what your key can do, the team with its counts, the members, the top-level folders with their counts, and the most recently changed videos (stack heads). One call instead of five.",
	requires: [],
	readOnly: true,
	inputSchema: lazySchema(() =>
		z.object({
			recentLimit: z
				.number()
				.int()
				.min(1)
				.max(50)
				.default(10)
				.describe("How many recently changed videos to list. Default 10."),
		}),
	),
	async run(context, { recentLimit }) {
		const notes: string[] = [];
		const [teamRes, membersRes, foldersRes, recentRes] = await Promise.all([
			context.can("team:read") ? context.get<{ team: Team }>("/team") : null,
			context.can("team:read")
				? context.get<ListResponse<User>>("/team/members", { limit: OVERVIEW_MEMBER_LIMIT })
				: null,
			context.can("folders:read")
				? context.get<ListResponse<FolderExpanded>>("/folders", {
						parent: "root",
						expand: "counts",
						limit: OVERVIEW_FOLDER_LIMIT,
					})
				: null,
			context.can("videos:read")
				? context.get<ListResponse<VideoExpanded>>("/videos", {
						sort: "recent",
						limit: recentLimit,
						expand: "folder",
					})
				: null,
		]);
		if (!teamRes) notes.push("No team:read scope: team and members skipped.");
		else if (!teamRes.ok) notes.push(`Team unavailable: ${describeApiError(teamRes)}`);
		if (membersRes && !membersRes.ok) notes.push(`Members unavailable: ${describeApiError(membersRes)}`);
		if (membersRes?.ok && membersRes.data.nextCursor)
			notes.push(
				`Only the first ${OVERVIEW_MEMBER_LIMIT} members are listed; page GET /team/members for the rest.`,
			);
		if (!foldersRes) notes.push("No folders:read scope: folders skipped.");
		else if (!foldersRes.ok) notes.push(`Folders unavailable: ${describeApiError(foldersRes)}`);
		if (foldersRes?.ok && foldersRes.data.nextCursor)
			notes.push(
				`Only the first ${OVERVIEW_FOLDER_LIMIT} top-level folders are listed; page api folders.list for the rest.`,
			);
		if (!recentRes) notes.push("No videos:read scope: recent videos skipped.");
		else if (!recentRes.ok) notes.push(`Recent videos unavailable: ${describeApiError(recentRes)}`);

		const { whoami } = context.caller;
		return textResult({
			you: {
				name: whoami.user.name,
				email: whoami.user.email,
				role: whoami.user.role,
				via: whoami.via,
				key: whoami.key
					? { id: whoami.key.id, name: whoami.key.name, expiresAt: iso(whoami.key.expiresAt) }
					: null,
				effectiveScopes: whoami.effectiveScopes,
				constraints: whoami.constraints,
			},
			team: teamRes?.ok
				? { ...whoami.team, counts: teamRes.data.team.counts, storage: teamRes.data.team.storage }
				: whoami.team,
			members: membersRes?.ok
				? membersRes.data.data.map((m) => ({ id: m.id, name: m.name, email: m.email, role: m.role }))
				: null,
			folders: foldersRes?.ok
				? foldersRes.data.data.map((f) => ({
						id: f.id,
						name: f.name,
						...(f.description ? { description: f.description } : {}),
						...(f.counts ? { counts: f.counts } : {}),
					}))
				: null,
			recentVideos: recentRes?.ok
				? recentRes.data.data.map((v) => ({
						...videoSummary(v),
						...(v.folder ? { folderPath: path(v.folder.path) } : {}),
					}))
				: null,
			notes,
			next: "watch_video to see a video, review_summary for its feedback, find to search titles, comments and transcripts, api folders.tree to browse a folder.",
		});
	},
});

const watchVideo = defineTool({
	name: "watch_video",
	title: "Watch a video",
	description:
		"Look at and listen to a video in one call: its metadata, folder path, versions and variants, linked videos, evenly spaced frames (signed URLs, and up to 6 as images), and the transcript with [m:ss] timestamps. Degrades gracefully: if frames or transcript aren't available, the rest still comes back with a note.",
	requires: ["videos:read"],
	readOnly: true,
	inputSchema: lazySchema(() =>
		z.object({
			videoId: VIDEO_ID,
			frameCount: z
				.number()
				.int()
				.min(1)
				.max(24)
				.default(8)
				.describe("Frames to sample evenly across the video. Default 8."),
			includeTranscript: z.boolean().default(true).describe("Include the transcript. Default true."),
			includeImages: z
				.boolean()
				.default(true)
				.describe("Return up to 6 frames as images, not just URLs. Default true."),
		}),
	),
	async run(context, { videoId, frameCount, includeTranscript, includeImages }) {
		const notes: string[] = [];
		// Frames, their images and the transcript are asked for alongside the
		// video itself; a video that isn't ready answers them 409, ignored below.
		const media = context.can("media:read");
		const imageNotes: string[] = [];
		const framesP = media
			? context.get<FramesResponse>(`/videos/${enc(videoId)}/frames`, {
					count: frameCount,
					width: AGENT_FRAME_WIDTH,
				})
			: null;
		const [res, framesRes, transcriptRes, fetchedImages] = await Promise.all([
			context.get<{ video: VideoExpanded }>(`/videos/${enc(videoId)}`, {
				expand: "folder,versions,variants,links",
			}),
			framesP,
			media && includeTranscript
				? context.get<TranscriptResponse>(`/videos/${enc(videoId)}/transcript`, { format: "json" })
				: null,
			framesP?.then((r) =>
				r.ok && includeImages && r.data.frames.length > 0 ? frameImages(r.data.frames, imageNotes) : [],
			) ?? [],
		]);
		if (!res.ok) return apiErrorResult(res);
		const { video } = res.data;
		let frames: FrameResponse[] = [];
		let transcript: { status: string; language: string | null; text: string } | null = null;
		let images: Awaited<ReturnType<typeof frameImages>> = [];

		if (!media) {
			notes.push("No media:read scope: frames and transcript skipped.");
		} else if (video.status !== "ready") {
			notes.push(
				`The video is ${video.status}; frames and transcript come once it is ready (wait_for_video_ready).`,
			);
		} else {
			if (framesRes?.ok) {
				frames = framesRes.data.frames;
				images = fetchedImages;
			} else if (framesRes) notes.push(`Frames unavailable: ${describeApiError(framesRes)}`);
			if (transcriptRes?.ok) {
				const t = transcriptRes.data;
				transcript = {
					status: t.status,
					language: t.language,
					text: trimTranscript(cueLines(t.cues), notes),
				};
				if (t.status !== "ready") notes.push(`Transcript is ${t.status}.`);
			} else if (transcriptRes) {
				notes.push(`Transcript unavailable: ${describeApiError(transcriptRes)}`);
			}
		}
		if (!video.isHead)
			notes.push("This isn't the stack's head (the current cut); versions lists the others.");
		if (images.length > 0 || frames.length > 0) notes.push(...imageNotes);
		return textResult(
			{
				video: videoSummary(video),
				folder: video.folder ? { id: video.folder.id, path: path(video.folder.path) } : null,
				versions:
					video.versions?.data.map((g) => ({
						versionNumber: g.versionNumber,
						pickedId: g.pickedId,
						variants: g.variants.map((v) => ({
							id: v.id,
							variant: v.variant,
							status: v.status,
							isHead: v.isHead,
						})),
					})) ?? [],
				links: video.links?.data.map((v) => ({ id: v.id, title: v.title, kind: v.kind })) ?? [],
				frames: frames.map((f) => ({
					timeSeconds: f.timeSeconds,
					timecode: formatDuration(f.timeSeconds),
					url: f.url,
				})),
				transcript,
				notes,
			},
			images,
		);
	},
});

/** The drawing on a comment as an SVG the size of the frame, to read or composite over the frame image. */
function annotationOverlay(annotation: Annotation | null, video: Pick<Video, "width" | "height"> | null) {
	if (!annotation) return null;
	const aspect = video?.width && video.height ? video.height / video.width : 9 / 16;
	const width = AGENT_FRAME_WIDTH;
	const height = Math.round(width * aspect);
	return { width, height, svg: toSvg(annotation, width, height) };
}

const commentContext = defineTool({
	name: "comment_context",
	title: "A comment in context",
	description:
		"Everything needed to act on one comment: the comment and its whole thread, the video it is on, the frame at its timestamp (URL and image), anything the reviewer drew on the frame (annotation in 0..1 picture coordinates, plus an SVG overlay the size of the frame image), and the transcript around it.",
	requires: ["comments:read"],
	readOnly: true,
	inputSchema: lazySchema(() =>
		z.object({
			commentId: z.string().min(1).describe("Comment id (a top-level comment or a reply)."),
			windowSeconds: z
				.number()
				.min(1)
				.max(60)
				.default(10)
				.describe("Transcript to include on each side of the comment's timestamp, in seconds. Default 10."),
			includeImage: z.boolean().default(true).describe("Return the frame as an image. Default true."),
		}),
	),
	async run(context, { commentId, windowSeconds, includeImage }) {
		const notes: string[] = [];
		const res = await context.get<{ comment: CommentExpanded }>(`/comments/${enc(commentId)}`, {
			expand: "replies,video",
		});
		if (!res.ok) return apiErrorResult(res);
		const comment = res.data.comment;
		const videoId = comment.videoId;
		const t = comment.range?.start ?? comment.timestampSeconds;
		const media = context.can("media:read");
		const imageNotes: string[] = [];
		// The thread's root (for a reply), the video, the frame (and its image)
		// and the transcript around the comment, all at once.
		const framesP = media
			? context.get<FramesResponse>(`/videos/${enc(videoId)}/frames`, { t, width: AGENT_FRAME_WIDTH })
			: null;
		const [parent, videoRes, framesRes, transcriptRes, images] = await Promise.all([
			comment.parentId
				? context.get<{ comment: CommentExpanded }>(`/comments/${enc(comment.parentId)}`, {
						expand: "replies,video",
					})
				: null,
			context.can("videos:read") ? context.get<{ video: Video }>(`/videos/${enc(videoId)}`) : null,
			framesP,
			media
				? context.get<TranscriptResponse>(`/videos/${enc(videoId)}/transcript`, {
						format: "json",
						from: Math.max(0, t - windowSeconds),
						to: (comment.range?.end ?? t) + windowSeconds,
					})
				: null,
			framesP?.then((r) => {
				const first = r.ok ? r.data.frames[0] : undefined;
				return first && includeImage ? frameImages([first], imageNotes) : [];
			}) ?? [],
		]);
		let root: CommentExpanded = comment;
		if (parent?.ok) root = parent.data.comment;
		else if (parent) notes.push(`Thread unavailable: ${describeApiError(parent)}`);
		const thread = [root, ...(root.replies?.data ?? [])];
		if (root.replies?.truncated) notes.push("The thread is long; only its first replies are shown.");
		if (!media) notes.push("No media:read scope: frame and transcript skipped.");
		if (framesRes && !framesRes.ok) notes.push(`Frame unavailable: ${describeApiError(framesRes)}`);
		if (transcriptRes && !transcriptRes.ok)
			notes.push(`Transcript unavailable: ${describeApiError(transcriptRes)}`);
		const nearby =
			transcriptRes?.ok && transcriptRes.data.status === "ready" ? cueLines(transcriptRes.data.cues) : null;
		if (transcriptRes?.ok && transcriptRes.data.status !== "ready")
			notes.push(`Transcript is ${transcriptRes.data.status}.`);
		const frame = framesRes?.ok ? (framesRes.data.frames[0] ?? null) : null;
		const video = videoRes?.ok ? videoRes.data.video : null;
		const overlay = annotationOverlay(comment.annotation, video);
		if (overlay)
			notes.push(
				"The reviewer drew on the frame: annotation has the shapes (coordinates are fractions of the picture, 0..1 from the top left); annotationOverlay.svg draws them at the frame image's size.",
			);
		notes.push(...imageNotes);

		return textResult(
			{
				comment: commentView(comment),
				thread: thread.map(commentView),
				timecode: comment.timecode,
				video: video ? videoSummary(video) : (comment.video ?? null),
				frame: frame ? { timeSeconds: frame.timeSeconds, url: frame.url } : null,
				annotationOverlay: overlay,
				transcriptAround: nearby,
				notes,
			},
			images,
		);
	},
});

function commentView(c: Comment) {
	return {
		id: c.id,
		parentId: c.parentId,
		author: c.author.name,
		...(c.author.via ? { viaApiKey: c.author.via.keyName ?? c.author.via.keyId } : {}),
		text: c.text,
		timestampSeconds: c.timestampSeconds,
		timecode: c.timecode,
		...(c.range ? { range: c.range } : {}),
		...(c.annotation ? { annotation: c.annotation } : {}),
		resolved: c.resolved,
		createdAt: iso(c.createdAt),
		...(c.editedAt ? { editedAt: iso(c.editedAt) } : {}),
	};
}

const REVIEW_COMMENT_LIMIT = 200;

const reviewSummary = defineTool({
	name: "review_summary",
	title: "Review summary for a cut",
	description:
		"Where a cut stands in review: open and resolved threads grouped by timestamp (each with its replies), counts, the review status, and how its other versions and variants compare. Use it before making changes or replying to feedback.",
	requires: ["videos:read", "comments:read"],
	readOnly: true,
	inputSchema: lazySchema(() => z.object({ videoId: VIDEO_ID })),
	async run(context, { videoId }) {
		const notes: string[] = [];
		const [videoRes, commentsRes] = await Promise.all([
			context.get<{ video: VideoExpanded }>(`/videos/${enc(videoId)}`, { expand: "versions" }),
			context.get<ListResponse<CommentExpanded>>("/comments", {
				video: videoId,
				topLevel: true,
				expand: "replies",
				sort: "time",
				limit: REVIEW_COMMENT_LIMIT,
			}),
		]);
		if (!videoRes.ok) return apiErrorResult(videoRes);
		if (!commentsRes.ok) return apiErrorResult(commentsRes);
		if (commentsRes.data.nextCursor)
			notes.push(
				`Only the first ${REVIEW_COMMENT_LIMIT} threads are shown; page api comments.list for the rest.`,
			);
		const { video } = videoRes.data;
		const threads = commentsRes.data.data.map((c) => ({
			...commentView(c),
			replies: (c.replies?.data ?? []).map((r) => ({ id: r.id, author: r.author.name, text: r.text })),
		}));
		/** Threads at the same second, in time order. */
		const group = (items: typeof threads) => {
			const groups = new Map<number, typeof threads>();
			for (const t of items) {
				const second = Math.floor(t.timestampSeconds);
				groups.set(second, [...(groups.get(second) ?? []), t]);
			}
			return [...groups.entries()].map(([second, items]) => ({
				timestampSeconds: second,
				timecode: formatDuration(second),
				threads: items,
			}));
		};
		const open = threads.filter((t) => !t.resolved);
		const resolved = threads.filter((t) => t.resolved);
		if (!video.isHead)
			notes.push("This isn't the stack's head; feedback on other versions and variants is on their own ids.");
		return textResult({
			video: videoSummary(video),
			counts: {
				openThreads: open.length,
				resolvedThreads: resolved.length,
				replies: threads.reduce((sum, t) => sum + t.replies.length, 0),
			},
			open: group(open),
			resolved: group(resolved),
			versions:
				video.versions?.data.flatMap((g) =>
					g.variants.map((v) => ({
						id: v.id,
						versionNumber: v.versionNumber,
						variant: v.variant,
						picked: v.picked,
						isHead: v.isHead,
						commentCount: v.commentCount,
						unresolvedCommentCount: v.unresolvedCommentCount,
					})),
				) ?? [],
			notes,
		});
	},
});

const find = defineTool({
	name: "find",
	title: "Find anything",
	description:
		"Search the team in one call: folder names, video titles and descriptions, comment text, and spoken words in transcripts (case-insensitive substring). Returns each hit with its folder path, and for comments and transcripts the time in seconds to jump to.",
	requires: ["folders:read"],
	readOnly: true,
	inputSchema: lazySchema(() =>
		z.object({
			query: z.string().trim().min(1).max(200).describe("Text to look for."),
			limit: z.number().int().min(1).max(100).default(30).describe("Most hits to return. Default 30."),
		}),
	),
	async run(context, { query, limit }) {
		const res = await context.get<ListResponse<SearchHit>>("/search", { q: query, limit });
		if (!res.ok) return apiErrorResult(res);
		const hits = res.data.data.map((h) => ({
			type: h.type,
			id: h.id,
			title: h.title,
			path: path(h.path),
			...(h.snippet ? { snippet: h.snippet } : {}),
			...(h.t !== null ? { timeSeconds: h.t, timecode: formatDuration(h.t) } : {}),
			...(h.video ? { video: summarizeHitVideo(h.video) } : {}),
			...(h.comment ? { commentId: h.comment.id, videoId: h.comment.videoId } : {}),
		}));
		return textResult({
			query,
			hits,
			...(res.data.nextCursor
				? {
						more: `api search.query {q, cursor: "${res.data.nextCursor}"} for the next page; add types=frames,speech,shots to search the picture and speech.`,
					}
				: {}),
		});
	},
});

/** The hit's own id and title already name the video (its videoId for comment hits). */
function summarizeHitVideo(v: VideoSummary) {
	return { kind: v.kind, status: v.status, versionNumber: v.versionNumber };
}

const CONTENT_TYPES: Record<string, string> = {
	mov: "video/quicktime",
	mp4: "video/mp4",
	m4v: "video/x-m4v",
	mxf: "application/mxf",
	mkv: "video/x-matroska",
	webm: "video/webm",
	avi: "video/x-msvideo",
	braw: "application/octet-stream",
	r3d: "application/octet-stream",
};

/** Single-quoted for POSIX shells. */
const shellQuote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

const uploadInstructions = defineTool({
	name: "upload_instructions",
	title: "How to upload a local file",
	description:
		"For a video file on your machine, returns the exact steps to upload it: the kinema CLI command (recommended), a single curl PUT for files up to 100 MB, or the multipart flow for anything bigger (api videos.create or versions.create, uploads.start, uploads.sign_parts, a curl PUT per part with its byte range, uploads.complete). Calls nothing itself; file bytes never pass through MCP. For a file already at an https URL, use api files.import instead.",
	requires: ["uploads:write"],
	readOnly: true,
	inputSchema: lazySchema(() =>
		z.object({
			filePath: z.string().min(1).describe("Path of the file on the machine that will upload it."),
			folderId: z.string().min(1).describe("Folder id to upload into."),
			sizeBytes: z
				.number()
				.int()
				.positive()
				.optional()
				.describe(
					"File size in bytes, if known (stat). With it, the steps pick PUT or multipart and list exact part numbers and byte ranges.",
				),
			kind: z
				.enum(["cut", "raw"])
				.default("cut")
				.describe("cut for an edit to review, raw for footage. Default cut."),
			title: z.string().trim().min(1).max(200).optional().describe("Title; defaults to the file name."),
			versionOf: z
				.string()
				.min(1)
				.optional()
				.describe("Upload as the next version of this cut's stack (any video id in the stack)."),
		}),
	),
	async run(context, { filePath, folderId, sizeBytes, kind, title, versionOf }) {
		const filename = filePath.split(/[\\/]/).pop() || filePath;
		const extension = filename.includes(".") ? (filename.split(".").pop() ?? "").toLowerCase() : "";
		const contentType = CONTENT_TYPES[extension] ?? "application/octet-stream";
		const videoTitle = title ?? filename.replace(/\.[^.]+$/, "");
		const tier = kind === "cut" ? "2160p" : "1080p";
		const file = shellQuote(filePath);
		const partCount = sizeBytes ? Math.ceil(sizeBytes / PART_SIZE_BYTES) : null;
		const small = sizeBytes !== undefined && sizeBytes <= MAX_PUT_UPLOAD_BYTES;
		const notes: string[] = [];
		if (!context.can("videos:write"))
			notes.push("Your key lacks videos:write, which creating the video needs.");

		const cli = [
			`KINEMA_API_KEY=<your key> kinema upload ${file} --project ${folderId} --kind ${kind}`,
			title ? ` --title ${shellQuote(title)}` : "",
			versionOf ? ` --version-of ${versionOf}` : "",
			` --server ${context.caller.site.apiOrigin}`,
		].join("");

		const ranges =
			sizeBytes && partCount
				? Array.from({ length: Math.min(partCount, 20) }, (_, i) => {
						const start = i * PART_SIZE_BYTES;
						const end = Math.min(sizeBytes, start + PART_SIZE_BYTES) - 1;
						return { partNumber: i + 1, firstByte: start, lastByte: end, bytes: end - start + 1 };
					})
				: [];
		if (partCount && partCount > ranges.length) {
			notes.push(
				`Only the first ${ranges.length} of ${partCount} byte ranges are listed; part n starts at (n-1)*${PART_SIZE_BYTES}.`,
			);
		}

		const create = versionOf
			? {
					what: "Create the next version of the stack",
					tool: "api",
					arguments: { op: "versions.create", args: { videoId: versionOf, title: videoTitle } },
					keep: "video.id",
				}
			: {
					what: "Create the video record",
					tool: "api",
					arguments: {
						op: "videos.create",
						args: { folderId, kind, title: videoTitle, resolutionTier: tier },
					},
					keep: "video.id",
				};

		const put = {
			what: `Files up to ${MAX_PUT_UPLOAD_BYTES} bytes (100 MiB): send the bytes in one request. Processing starts when it returns.`,
			shell: `curl -sS -X PUT --data-binary @${file} -H "Authorization: Bearer $KINEMA_API_KEY" -H 'Content-Type: ${contentType}' '${context.caller.site.apiOrigin}/api/videos/<video.id>/files/source?filename=${encodeURIComponent(filename)}'`,
		};

		const multipart = [
			{
				what: "Start the multipart upload of the original (role source)",
				tool: "api",
				arguments: {
					op: "uploads.start",
					args: {
						videoId: "<video.id>",
						role: "source",
						filename,
						contentType,
						sizeBytes: sizeBytes ?? "<size from step 1>",
					},
				},
				keep: `upload.uploadId, partSizeBytes (${PART_SIZE_BYTES}) and partCount${partCount ? ` (${partCount} for this size)` : ""}`,
			},
			{
				what: "Presign part URLs, at most 100 per call; they expire after 1 hour, so sign in batches as you go",
				tool: "api",
				arguments: {
					op: "uploads.sign_parts",
					args: {
						uploadId: "<upload.uploadId>",
						partNumbers: partCount
							? Array.from({ length: Math.min(partCount, 100) }, (_, i) => i + 1)
							: [1, 2, "…"],
					},
				},
			},
			{
				what: "PUT each part's bytes to its URL and record the ETag response header. Part n is bytes (n-1)*partSizeBytes up to partSizeBytes long; only the last part is shorter. No Authorization header.",
				shell: `n=1; URL='<url for part n>'; dd if=${file} bs=${PART_SIZE_BYTES} skip=$((n-1)) count=1 status=none | curl -sS -X PUT --data-binary @- -H 'Content-Type:' -D - -o /dev/null "$URL" | grep -i '^etag'`,
				byteRanges: ranges,
			},
			{
				what: "Finish: every part exactly once, with its ETag. This starts processing.",
				tool: "api",
				arguments: {
					op: "uploads.complete",
					args: { uploadId: "<upload.uploadId>", parts: [{ partNumber: 1, etag: '"<etag>"' }] },
				},
			},
		];

		const steps = [
			{
				what: "Get the file's size in bytes",
				shell: `stat -f%z ${file}  # macOS; on Linux: stat -c%s ${file}`,
			},
			create,
			...(small ? [put] : multipart),
			{ what: "Wait until it plays", tool: "wait_for_video_ready", arguments: { videoId: "<video.id>" } },
		].map((step, i) => ({ step: i + 1, ...step }));

		return textResult({
			file: { path: filePath, filename, contentType, sizeBytes: sizeBytes ?? null, partCount },
			recommended: {
				why: "The CLI makes a 1080p review copy first so review starts sooner, uploads in parallel, retries, and resumes after interruptions (kinema resume).",
				command: cli,
			},
			manual: steps,
			...(small ? { alternative: { multipart } } : sizeBytes === undefined ? { alternative: { put } } : {}),
			resume:
				"If a multipart upload is interrupted, api uploads.list_parts shows the parts storage already has; sign and PUT only the missing ones, then uploads.complete.",
			notes,
		});
	},
});

const POLL_INTERVAL_MS = 3_000;

const waitForVideoReady = defineTool({
	name: "wait_for_video_ready",
	title: "Wait for a video to be ready",
	description:
		"Polls a video until it is ready to play or has failed, for up to 50 seconds, and returns its final state. Call it again if it is still processing.",
	requires: ["videos:read"],
	readOnly: true,
	inputSchema: lazySchema(() =>
		z.object({
			videoId: VIDEO_ID,
			timeoutSeconds: z
				.number()
				.int()
				.min(1)
				.max(50)
				.default(45)
				.describe("How long to wait, in seconds. 1 to 50; default 45."),
		}),
	),
	firstGet: ({ videoId }) => ({ path: `/videos/${enc(videoId)}` }),
	async run(context, { videoId, timeoutSeconds }) {
		const deadline = Date.now() + timeoutSeconds * 1000;
		for (;;) {
			const res = await context.get<{ video: Video }>(`/videos/${enc(videoId)}`);
			if (!res.ok) return apiErrorResult(res);
			const { video } = res.data;
			const done = video.status === "ready" || video.status === "failed";
			if (done || Date.now() + POLL_INTERVAL_MS > deadline) {
				return textResult({
					ready: video.status === "ready",
					timedOut: !done,
					video: videoSummary(video),
					...(done ? {} : { next: "Still processing; call wait_for_video_ready again." }),
				});
			}
			await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
		}
	},
});

export const AGENT_TOOLS: readonly AgentTool[] = [
	kinemaOverview,
	watchVideo,
	commentContext,
	reviewSummary,
	find,
	uploadInstructions,
	waitForVideoReady,
];

export function registerAgentTools(server: McpServer, context: ToolContext): string[] {
	const names: string[] = [];
	for (const tool of AGENT_TOOLS) {
		if (!context.can(...tool.requires)) continue;
		server.registerTool(
			tool.name,
			{
				title: tool.title,
				description:
					tool.requires.length === 0
						? `${tool.description} Needs no scope; shows only what your scopes allow.`
						: `${tool.description} Needs scope${tool.requires.length > 1 ? "s" : ""} ${tool.requires.join(", ")}.`,
				inputSchema: tool.inputSchema,
				annotations: tool.annotations,
			},
			(args) => tool.run(context, args),
		);
		names.push(tool.name);
	}
	return names;
}

/** The review_cut prompt: a guided review of one cut. */
export function registerPrompts(server: McpServer, context: ToolContext): void {
	if (!context.can("videos:read", "comments:read")) return;
	const canComment = context.can("comments:write");
	server.registerPrompt(
		"review_cut",
		{
			title: "Review a cut",
			description: "Watch a cut, read its existing feedback, and leave timestamped review notes.",
			argsSchema: z.object({
				videoId: z.string().min(1).describe("Video id of the cut to review."),
				focus: z.string().optional().describe("What to pay attention to, e.g. pacing, audio, brand."),
			}),
		},
		({ videoId, focus }) => ({
			messages: [
				{
					role: "user",
					content: {
						type: "text",
						text: [
							`Review the Kinema cut ${videoId}${focus ? `, focusing on ${focus}` : ""}.`,
							"1. Call watch_video with frameCount 12 to see it and read the transcript.",
							"2. Call review_summary to see what reviewers already said, so you don't repeat open notes.",
							"3. For anything worth a closer look, call api media.frames with t set to that time in seconds.",
							canComment
								? "4. Leave each note with api comments.create at the exact timestampSeconds, one issue per comment, specific and actionable. Reply to an existing thread (parentId) rather than duplicating it. Use range {start, end} for a note about a stretch, not one moment."
								: "4. List your notes with their timecodes; your key can't post comments.",
							"5. Finish with a short summary: what works, the most important fixes, and whether it is ready (review, rework or done).",
						].join("\n"),
					},
				},
			],
		}),
	);
}
