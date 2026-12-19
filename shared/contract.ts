// The browser, Worker, CLI and agents share one API contract. Define core
// entities and common response shapes here. Keep resource-specific schemas
// together in shared/schemas/<area>.ts and infer TypeScript types from Zod.
// The registry in shared/operations/ connects endpoints to these schemas
// for validation, documentation and OpenAPI.
//
// Conventions (docs/api.md, "Conventions", has the long form)
// - JSON under /api. Ids are opaque strings. Record times are epoch
//   milliseconds (`*At`); media positions are seconds as floats (`*Seconds`,
//   `t`); sizes are bytes (`*Bytes`).
// - The team is implicit: every caller belongs to one team.
// - Folders are stored in the `projects` table; the API says folder.
// - Every list returns `{ data, nextCursor }` and takes `limit` + `cursor`.
// - Single resources come wrapped by name (`{ video }`), carry an `etag`
//   (their updatedAt), and PATCH accepts `If-Match` (412 when stale).
// - Errors are `{ error: { code, message, hint?, docs, details?, requestId } }`
//   with `code` from ERROR_CODES.

import { z } from "zod";
import { annotationSchema, MAX_ANNOTATION_BYTES } from "./annotations.ts";
import { cameraMetadataSchema } from "./camera.ts";
import { lazySchema } from "./lazy.ts";
import { TIMECODE_FORMS, TIMECODE_PATTERN } from "./timecode.ts";

// ---------------------------------------------------------------------------
// Enums

export const ROLES = ["admin", "member", "viewer"] as const;
export type Role = (typeof ROLES)[number];

export const VIDEO_KINDS = ["cut", "raw"] as const;
export type VideoKind = (typeof VIDEO_KINDS)[number];

export const VIDEO_STATUSES = ["uploading", "processing", "ready", "failed"] as const;
export type VideoStatus = (typeof VIDEO_STATUSES)[number];

export const WORKFLOW_STATUSES = ["review", "rework", "done"] as const;
export type WorkflowStatus = (typeof WORKFLOW_STATUSES)[number];

export const RESOLUTION_TIERS = ["1080p", "2160p"] as const;
export type ResolutionTier = (typeof RESOLUTION_TIERS)[number];

/** A video has up to two files: the original (`source`) and a smaller review copy (`proxy`). */
export const FILE_ROLES = ["source", "proxy"] as const;
export type FileRole = (typeof FILE_ROLES)[number];

export const FILE_STATUSES = ["missing", "uploading", "ready", "failed"] as const;
export type FileStatus = (typeof FILE_STATUSES)[number];

/** R2 storage classes (the storage area moves files between them). */
export const STORAGE_CLASSES = ["Standard", "InfrequentAccess"] as const;
export type StorageClass = (typeof STORAGE_CLASSES)[number];

/** How a file's bytes are arriving: presigned multipart parts, one PUT, or a server-side import from a URL. */
export const UPLOAD_METHODS = ["multipart", "put", "import"] as const;
export type UploadMethod = (typeof UPLOAD_METHODS)[number];

// ---------------------------------------------------------------------------
// Errors: a closed set of codes. `status` is the usual HTTP status; `hint` is
// the default next step (a handler may give a more specific one).

export const ERROR_CODES = {
	// 400
	invalid_body: {
		status: 400,
		hint: "Fix the field named in the message; the body schema is in the reference.",
	},
	invalid_json: { status: 400, hint: "Send a JSON object as the body." },
	invalid_query: { status: 400, hint: "Fix the query parameter named in the message." },
	invalid_cursor: { status: 400, hint: "Pass back nextCursor exactly as the previous page returned it." },
	invalid_expand: { status: 400, hint: "Use only the expand values the operation lists." },
	invalid_timecode: { status: 400, hint: "Send seconds, or a timecode like 01:02:03.500 or 01:02:03:12." },
	invalid_idempotency_key: { status: 400, hint: "Use an Idempotency-Key of at most 255 characters." },
	invalid_parent: {
		status: 400,
		hint: "Use a parent that exists in the same team (and video, for replies).",
	},
	invalid_folder: { status: 400, hint: "Use a folder id from GET /folders." },
	invalid_link: { status: 400, hint: "Links join a cut and a raw clip in the same team." },
	invalid_version: { status: 400, hint: "Only cuts have versions; raw clips are single videos." },
	invalid_variant: { status: 400, hint: "Give the variant a non-empty name, unique within its version." },
	invalid_order: {
		status: 400,
		hint: "List every version of the stack exactly once, by any of its video ids.",
	},
	invalid_parts: { status: 400, hint: "Use part numbers from 1 to partCount, each once." },
	too_many_parts: {
		status: 400,
		hint: "Send a larger partSizeBytes: at most 10,000 parts (sizeBytes / 10,000, rounded up).",
	},
	incomplete_upload: {
		status: 400,
		hint: "Upload the missing parts (GET /uploads/:uploadId/parts lists them), then complete.",
	},
	etag_mismatch: { status: 400, hint: "Re-upload that part and use the ETag its PUT returns." },
	part_size_mismatch: { status: 400, hint: "Every part except the last must be exactly partSizeBytes." },
	invalid_url: { status: 400, hint: "Use a public https URL that serves the file directly." },
	invalid_webhook_url: { status: 400, hint: "Use a public https URL." },
	invalid_batch: { status: 400, hint: "Send 1 to 50 requests with relative /api paths; /batch can't nest." },
	invalid_emoji: { status: 400, hint: "Use one emoji (URL-encoded) or a name like thumbsup, heart, eyes." },
	invalid_attachment: {
		status: 400,
		hint: "Attach images, PDFs or short clips within the size limit, uploaded by you to the same video and completed.",
	},
	// 401
	unauthenticated: { status: 401, hint: "Send an API key: Authorization: Bearer knm_…" },
	invalid_api_key: { status: 401, hint: "Check the key; create a new one in the web app if it was lost." },
	api_key_expired: { status: 401, hint: "Create a new key, or ask its owner to." },
	api_key_revoked: { status: 401, hint: "Create a new key, or ask its owner to." },
	// 403
	forbidden: { status: 403, hint: "Ask an admin for a role that allows this." },
	insufficient_scope: {
		status: 403,
		hint: "Use a key that has the scope named in the message (GET /whoami lists yours).",
	},
	outside_key_constraints: {
		status: 403,
		hint: "Use a key without a folder or kind limit, or stay inside this key's folders.",
	},
	ip_not_allowed: { status: 403, hint: "Call from an IP address in the key's allowedIps." },
	cross_site_request: { status: 403, hint: "Send writes from the app's own origin." },
	service_token_unsupported: { status: 403, hint: "Use an API key instead of an Access service token." },
	user_removed: { status: 403, hint: "Ask an admin to add you back to the team." },
	invalid_setup_token: {
		status: 403,
		hint: "Use the SETUP_TOKEN secret set on the Worker (wrangler secret put SETUP_TOKEN).",
	},
	invite_email_mismatch: { status: 403, hint: "Accept with the email address the invite was made for." },
	// 404
	not_found: { status: 404, hint: "Check the id; resources outside your key's folders also return 404." },
	// 409
	conflict: { status: 409, hint: "Reload the resource and try again." },
	cycle: { status: 409, hint: "Move the folder somewhere outside its own subtree." },
	file_exists: { status: 409, hint: "Delete the video or create a new version to upload a different file." },
	not_ready: { status: 409, hint: "Wait for status ready (GET /videos/:id, or the video.ready event)." },
	not_uploading: { status: 409, hint: "Start an upload first (POST /videos/:id/files/:role/uploads)." },
	variant_exists: { status: 409, hint: "Pick another variant name; it must be unique within its version." },
	admin_email: { status: 409, hint: "Remove the address from ADMIN_EMAILS first." },
	last_admin: { status: 409, hint: "Make someone else an admin first." },
	setup_unavailable: {
		status: 409,
		hint: "Kinema is already set up: sign in, or ask an admin for an invite.",
	},
	account_exists: { status: 409, hint: "Sign in with that email instead." },
	builtin_auth_off: {
		status: 409,
		hint: "This deployment signs people in with Cloudflare Access; add people there instead.",
	},
	source_not_4k: { status: 409, hint: "Keep 1080p; 4K only helps when the file is larger than 1080 lines." },
	idempotency_conflict: {
		status: 409,
		hint: "Use a new Idempotency-Key for a different request, or wait for the first to finish.",
	},
	// 4xx other
	invite_unavailable: { status: 410, hint: "Ask an admin for a new invite link." },
	precondition_failed: {
		status: 412,
		hint: "GET the resource again and retry with its current etag in If-Match.",
	},
	length_required: { status: 411, hint: "Send a Content-Length header with the file." },
	payload_too_large: {
		status: 413,
		hint: "Use the multipart upload (POST /videos/:id/files/:role/uploads) for files over 100 MB.",
	},
	unsupported_media_type: { status: 415, hint: "Send Content-Type: application/json." },
	upgrade_required: { status: 426, hint: "Open it as a WebSocket." },
	rate_limited: { status: 429, hint: "Wait Retry-After seconds, then retry; batch work with POST /batch." },
	// 5xx
	internal: { status: 500, hint: "Retry; if it persists, report the requestId." },
	access_not_configured: { status: 500, hint: "Report this to the Kinema admins." },
	setup_token_missing: {
		status: 503,
		hint: "The operator must set it: pnpm exec wrangler secret put SETUP_TOKEN, then reload.",
	},
	qc_not_configured: {
		status: 503,
		hint: "Ask an admin to enable the QC runner in the deployment settings.",
	},
	playback_unavailable: { status: 500, hint: "Retry in a moment." },
	mux_error: { status: 502, hint: "Retry in a moment." },
	storage_error: { status: 502, hint: "Retry; completing an upload again is safe." },
	upstream_error: { status: 502, hint: "Check that the URL serves the file, then import again." },
} as const satisfies Record<string, { status: number; hint: string }>;
export type ErrorCode = keyof typeof ERROR_CODES;
export const ERROR_CODE_LIST = Object.keys(ERROR_CODES) as [ErrorCode, ...ErrorCode[]];

/** Link to an error code's section in the docs served at `apiOrigin`/docs.md. */
export function errorDocsUrl(code: ErrorCode, apiOrigin: string): string {
	return `${apiOrigin}/docs.md#error-${code.replaceAll("_", "-")}`;
}

export const apiErrorSchema = lazySchema(() =>
	z
		.object({
			error: z.object({
				code: z.enum(ERROR_CODE_LIST).describe("Stable, machine-readable error code."),
				message: z.string().describe("What went wrong, for people."),
				hint: z.string().optional().describe("One imperative sentence: what to do next."),
				docs: z.string().describe("Link to this code's section in /docs.md."),
				details: z.record(z.string(), z.unknown()).optional(),
				requestId: z
					.string()
					.describe("Quote it when reporting a problem; also the Kinema-Request-Id header."),
			}),
		})
		.meta({ id: "Error" }),
);
export type ApiError = z.infer<typeof apiErrorSchema>;

// ---------------------------------------------------------------------------
// Shared pieces

/** An id, as every resource carries it. */
export const id = lazySchema(() => z.string());
/** A time as Unix epoch milliseconds. */
export const epochMs = lazySchema(() => z.number().int());
const seconds = lazySchema(() => z.number());

export const etagSchema = lazySchema(() =>
	z.string().describe("Opaque version tag (the updatedAt); send it in If-Match to make a write conditional."),
);

/** `{ data, truncated }`: an inlined list, capped; truncated means there is more (use the list endpoint). */
export function inlineList<T extends z.ZodType>(item: T) {
	return z.object({ data: z.array(item), truncated: z.boolean() });
}

/** `{ data, nextCursor }`: every list endpoint. */
export function listOf<T extends z.ZodType>(item: T) {
	return z.object({
		data: z.array(item),
		nextCursor: z.string().nullable().describe("Pass as cursor for the next page; null on the last page."),
	});
}
export type ListResponse<T> = { data: T[]; nextCursor: string | null };
export type InlineList<T> = { data: T[]; truncated: boolean };

export const userSummarySchema = lazySchema(() =>
	z
		.object({ id, name: z.string(), email: z.string(), avatarUrl: z.string().nullable() })
		.meta({ id: "UserSummary" }),
);
export type UserSummary = z.infer<typeof userSummarySchema>;

export const userSchema = lazySchema(() =>
	userSummarySchema.extend({ role: z.enum(ROLES), createdAt: epochMs }).meta({ id: "User" }),
);
export type User = z.infer<typeof userSchema>;

export const breadcrumbSchema = lazySchema(() =>
	z.object({ id, name: z.string() }).meta({ id: "Breadcrumb" }),
);
export type Breadcrumb = z.infer<typeof breadcrumbSchema>;

// ---------------------------------------------------------------------------
// Team

export const teamCountsSchema = lazySchema(() =>
	z.object({
		members: z.number().int(),
		folders: z.number().int(),
		videos: z.number().int().describe("Video rows: every version and variant."),
		cuts: z.number().int().describe("Stacks of cuts (each counted once)."),
		rawClips: z.number().int(),
		comments: z.number().int(),
		openComments: z.number().int().describe("Unresolved top-level comments."),
	}),
);
export const storageSchema = lazySchema(() =>
	z.object({
		bytes: z.number().int().describe("Bytes of every uploaded file."),
		sourceBytes: z.number().int(),
		proxyBytes: z.number().int(),
	}),
);
export type Storage = z.infer<typeof storageSchema>;

export const teamSchema = lazySchema(() =>
	z
		.object({
			id,
			name: z.string(),
			slug: z.string(),
			createdAt: epochMs,
			updatedAt: epochMs,
			etag: etagSchema,
			counts: teamCountsSchema,
			storage: storageSchema,
		})
		.meta({ id: "Team" }),
);
export type Team = z.infer<typeof teamSchema>;

// ---------------------------------------------------------------------------
// Folders (the `projects` table)

export const folderSchema = lazySchema(() =>
	z
		.object({
			id,
			parentId: id.nullable().describe("The folder above; null at the top level."),
			name: z.string(),
			description: z.string().nullable(),
			createdAt: epochMs,
			updatedAt: epochMs,
			etag: etagSchema,
		})
		.meta({ id: "Folder" }),
);
export type Folder = z.infer<typeof folderSchema>;

export const folderCountsSchema = lazySchema(() =>
	z.object({
		folders: z.number().int().describe("Direct subfolders."),
		videos: z.number().int().describe("Stacks directly in this folder (heads only)."),
		cuts: z.number().int(),
		rawClips: z.number().int(),
		openComments: z
			.number()
			.int()
			.describe("Unresolved top-level comments on videos directly in this folder."),
	}),
);

// ---------------------------------------------------------------------------
// Videos

export const videoFileSchema = lazySchema(() =>
	z
		.object({
			role: z.enum(FILE_ROLES),
			status: z.enum(FILE_STATUSES),
			method: z.enum(UPLOAD_METHODS).nullable().describe("How the bytes arrived or are arriving."),
			filename: z.string().nullable(),
			contentType: z.string().nullable(),
			sizeBytes: z.number().int().nullable(),
			uploadedBytes: z
				.number()
				.int()
				.nullable()
				.describe("Bytes received so far while uploading; null otherwise."),
			uploadedFraction: z
				.number()
				.nullable()
				.describe("Upload progress 0..1 while uploading; null otherwise."),
			width: z.number().int().nullable().describe("Pixel size as the uploader probed it."),
			height: z.number().int().nullable(),
			sha256: z
				.string()
				.nullable()
				.describe("Hex SHA-256, when the uploader sent it (verified for PUT uploads)."),
			importUrl: z
				.string()
				.nullable()
				.describe("Origin and path of an import's source URL (query stripped)."),
			error: z.string().nullable().describe("Why the last upload or import failed."),
			uploadId: z
				.string()
				.nullable()
				.describe(
					"The in-flight multipart upload or import, for /uploads/:uploadId (DELETE cancels either).",
				),
			// Storage area (shared/schemas/storage.ts). Optional so older clients' fixtures stay valid.
			storageClass: z
				.enum(STORAGE_CLASSES)
				.nullable()
				.optional()
				.describe("R2 storage class: Standard or InfrequentAccess (cheaper to keep, $0.01/GB to read)."),
			verifiedAt: epochMs
				.nullable()
				.optional()
				.describe("When the stored bytes were last re-hashed (POST /videos/:id/files/:role/verify)."),
			verification: z
				.enum(["match", "mismatch", "recorded"])
				.nullable()
				.optional()
				.describe("Last re-hash: match, mismatch, or recorded (no sha256 to compare; the hash was stored)."),
			camera: cameraMetadataSchema
				.nullable()
				.optional()
				.describe("Camera metadata: start timecode, clip name, rate, gamma/gamut, model, lens."),
		})
		.meta({ id: "VideoFile" }),
);
export type VideoFile = z.infer<typeof videoFileSchema>;

/** Most SHA-256s one GET /files call looks up (D1 binds at most 100 parameters per query). */
export const MAX_SHA256_LOOKUP = 50;

/** A file found by its SHA-256 (GET /files): which video holds it, where, and whether it is ready. */
export const fileMatchSchema = lazySchema(() =>
	z
		.object({
			sha256: z.string().describe("The hex SHA-256 that matched (lowercase)."),
			videoId: z.string().describe("The video holding the file; the file is /videos/{videoId}/files/{role}."),
			folderId: z.string().describe("The video's folder."),
			role: z.enum(FILE_ROLES),
			status: z
				.enum(FILE_STATUSES)
				.describe("ready once the bytes are stored; uploading or failed while they haven't arrived."),
		})
		.meta({ id: "FileMatch" }),
);
export type FileMatch = z.infer<typeof fileMatchSchema>;

export const videoSchema = lazySchema(() =>
	z
		.object({
			id,
			folderId: id,
			kind: z.enum(VIDEO_KINDS),
			title: z.string(),
			description: z.string().nullable(),
			status: z.enum(VIDEO_STATUSES).describe("File pipeline: uploading, processing, ready or failed."),
			metadata: z.record(z.string(), z.string()).optional(),
			workflowStatus: z.enum(WORKFLOW_STATUSES).describe("Review state: review, rework or done."),
			resolutionTier: z.enum(RESOLUTION_TIERS),
			pendingResolutionTier: z.enum(RESOLUTION_TIERS).nullable(),
			stackId: id.describe("The stack of versions this video belongs to (the first version's id)."),
			versionNumber: z.number().int().describe("1-based position in the stack."),
			variant: z
				.string()
				.nullable()
				.describe('Name of this alternative within its version ("Warm"); null if unlabelled.'),
			picked: z.boolean().describe("The variant chosen for its version."),
			isHead: z
				.boolean()
				.describe("The stack's head: the picked (or only, or newest) variant of the highest version."),
			durationSeconds: seconds.nullable(),
			width: z.number().int().nullable(),
			height: z.number().int().nullable(),
			frameRate: z.number().nullable(),
			codec: z.string().nullable(),
			thumbnailTimeSeconds: seconds.nullable().describe("Poster frame time; null means Mux's default."),
			uploadedBy: userSummarySchema,
			source: videoFileSchema,
			proxy: videoFileSchema,
			commentCount: z.number().int(),
			unresolvedCommentCount: z.number().int(),
			errorMessage: z.string().nullable(),
			createdAt: epochMs,
			updatedAt: epochMs,
			etag: etagSchema,
		})
		.meta({ id: "Video" }),
);
export type Video = z.infer<typeof videoSchema>;

/** A compact video for trees and search hits. */
export const videoSummarySchema = lazySchema(() =>
	z
		.object({
			id,
			folderId: id,
			kind: z.enum(VIDEO_KINDS),
			title: z.string(),
			status: z.enum(VIDEO_STATUSES),
			workflowStatus: z.enum(WORKFLOW_STATUSES),
			stackId: id,
			versionNumber: z.number().int(),
			variant: z.string().nullable(),
			durationSeconds: seconds.nullable(),
			unresolvedCommentCount: z.number().int(),
			updatedAt: epochMs,
		})
		.meta({ id: "VideoSummary" }),
);
export type VideoSummary = z.infer<typeof videoSummarySchema>;

/** One version of a stack: its variants (one, unlabelled, for most versions). */
export const versionGroupSchema = lazySchema(() =>
	z
		.object({
			versionNumber: z.number().int(),
			pickedId: id.nullable().describe("The picked variant, if one is picked."),
			variants: z.array(videoSchema).describe("Oldest first."),
		})
		.meta({ id: "VersionGroup" }),
);
export type VersionGroup = z.infer<typeof versionGroupSchema>;

export const folderRefSchema = lazySchema(() =>
	z.object({ id, name: z.string(), path: z.array(breadcrumbSchema) }),
);
export type FolderRef = z.infer<typeof folderRefSchema>;

// ---------------------------------------------------------------------------
// Comments

export const timeRangeSchema = lazySchema(() =>
	z
		.object({ start: z.number().min(0), end: z.number().min(0) })
		.refine((r) => r.end >= r.start, { message: "end must not be before start." })
		.describe("A span of the video in seconds."),
);
export type TimeRange = z.infer<typeof timeRangeSchema>;

export const commentAuthorSchema = lazySchema(() =>
	userSummarySchema.extend({
		via: z
			.object({ keyId: id, keyName: z.string().nullable() })
			.nullable()
			.describe("Set when the comment was posted with an API key (an agent); null for people in the app."),
	}),
);
export type CommentAuthor = z.infer<typeof commentAuthorSchema>;

/** What a comment can carry: images, PDFs and short reference clips. */
export const ATTACHMENT_KINDS = ["image", "pdf", "video"] as const;
export type AttachmentKind = (typeof ATTACHMENT_KINDS)[number];

/** Accepted content types and the kind each is. Anything else is 400 invalid_attachment. */
export const ATTACHMENT_CONTENT_TYPES: Readonly<Record<string, AttachmentKind>> = {
	"image/png": "image",
	"image/jpeg": "image",
	"image/webp": "image",
	"image/gif": "image",
	"image/avif": "image",
	"image/heic": "image",
	"image/heif": "image",
	"application/pdf": "pdf",
	"video/mp4": "video",
	"video/quicktime": "video",
	"video/webm": "video",
	"video/x-m4v": "video",
};

/** Largest file per kind, in bytes. */
export const MAX_ATTACHMENT_BYTES: Readonly<Record<AttachmentKind, number>> = {
	image: 50 * 1024 ** 2,
	pdf: 100 * 1024 ** 2,
	video: 200 * 1024 ** 2,
};
export const MAX_ATTACHMENTS_PER_COMMENT = 10;

export const commentAttachmentSchema = lazySchema(() =>
	z
		.object({
			id,
			kind: z.enum(ATTACHMENT_KINDS).describe("image, pdf or video (a short reference clip)."),
			filename: z.string(),
			contentType: z.string(),
			sizeBytes: z.number().int(),
			width: z.number().int().nullable().describe("Pixels, when the uploader reported it (images, clips)."),
			height: z.number().int().nullable(),
			durationSeconds: z.number().nullable().describe("Clips only, when the uploader reported it."),
		})
		.meta({ id: "CommentAttachment" }),
);
export type CommentAttachment = z.infer<typeof commentAttachmentSchema>;

export const commentSchema = lazySchema(() =>
	z
		.object({
			id,
			videoId: id,
			stackId: id,
			folderId: id,
			parentId: id.nullable().describe("The comment this replies to; null for a top-level note."),
			author: commentAuthorSchema,
			agentJobId: id.optional().describe("Standalone editor job associated with this bot reply."),
			text: z.string(),
			timestampSeconds: seconds.describe("Where in the video, seconds from the start."),
			timecode: z
				.string()
				.describe("timestampSeconds as HH:MM:SS:FF (or HH:MM:SS.mmm without a known frame rate)."),
			sourceTimecode: z
				.string()
				.nullable()
				.optional()
				.describe(
					"Camera timecode at this moment: the file's start timecode plus timestampSeconds, at its rate.",
				),
			range: timeRangeSchema.nullable().describe("For a note about a span rather than a moment."),
			annotation: annotationSchema.nullable().describe("A drawing on the frame (shared/annotations.ts)."),
			resolved: z.boolean(),
			createdAt: epochMs,
			updatedAt: epochMs,
			editedAt: epochMs.nullable().describe("Set only when the text was edited."),
			etag: etagSchema,
			mentions: z
				.array(userSummarySchema)
				.describe(
					'Team members the text mentions ("@" + full name or email local part, ignoring case), in order. Ambiguous handles mention no one.',
				),
			attachments: z
				.array(commentAttachmentSchema)
				.describe(
					"Files on the comment, in order. URLs come from GET /videos/:videoId/attachments or GET /attachments/:attachmentId.",
				),
		})
		.meta({ id: "Comment" }),
);
export type Comment = z.infer<typeof commentSchema>;

// ---------------------------------------------------------------------------
// Expanded resources (expand=...)

export const folderExpandedSchema = lazySchema(() =>
	folderSchema
		.extend({
			path: z.array(breadcrumbSchema).optional().describe("expand=path: root first, this folder last."),
			children: inlineList(folderSchema).optional().describe("expand=children: subfolders by name."),
			videos: inlineList(videoSchema)
				.optional()
				.describe("expand=videos: the head of each stack, newest first."),
			counts: folderCountsSchema.optional().describe("expand=counts."),
			storage: storageSchema
				.optional()
				.describe("expand=storage: bytes in this folder and everything below it."),
		})
		.meta({ id: "FolderExpanded" }),
);
export type FolderExpanded = z.infer<typeof folderExpandedSchema>;

export const videoExpandedSchema = lazySchema(() =>
	videoSchema
		.extend({
			folder: folderRefSchema.optional().describe("expand=folder: the folder and its path."),
			versions: inlineList(versionGroupSchema)
				.optional()
				.describe("expand=versions: the stack, oldest first."),
			variants: inlineList(videoSchema)
				.optional()
				.describe("expand=variants: every variant of this version, this one included."),
			links: inlineList(videoSchema)
				.optional()
				.describe("expand=links: raw clips this cut uses, or cuts using this raw clip."),
			comments: inlineList(commentSchema)
				.optional()
				.describe("expand=comments (all) or comments.open (unresolved threads)."),
		})
		.meta({ id: "VideoExpanded" }),
);
export type VideoExpanded = z.infer<typeof videoExpandedSchema>;

export const commentExpandedSchema = lazySchema(() =>
	commentSchema
		.extend({
			replies: inlineList(commentSchema)
				.optional()
				.describe("expand=replies: the thread under this comment, oldest first."),
			video: videoSummarySchema.optional().describe("expand=video."),
		})
		.meta({ id: "CommentExpanded" }),
);
export type CommentExpanded = z.infer<typeof commentExpandedSchema>;

// ---------------------------------------------------------------------------
// Other responses

export const folderTreeSchema = lazySchema(() =>
	z
		.object({
			folder: folderSchema,
			folders: z
				.array(folderSchema.extend({ depth: z.number().int() }))
				.describe("Every folder below, parents before children."),
			videos: z.array(videoSummarySchema).describe("The head of every stack in the subtree."),
			truncated: z.boolean().describe("The subtree is larger than the caps (2000 folders, 5000 videos)."),
		})
		.meta({ id: "FolderTree" }),
);
export type FolderTree = z.infer<typeof folderTreeSchema>;

export const deleteResultSchema = lazySchema(() =>
	z
		.object({
			id,
			dryRun: z.boolean().describe("true: nothing was deleted; this is what would be."),
			deleted: z.boolean(),
			removes: z.object({
				folders: z.number().int(),
				videos: z.number().int(),
				comments: z.number().int(),
				files: z.number().int(),
				bytes: z.number().int(),
			}),
			folderIds: z.array(id),
			videoIds: z.array(id),
			commentIds: z.array(id),
		})
		.meta({ id: "DeleteResult" }),
);
export type DeleteResult = z.infer<typeof deleteResultSchema>;

export const memberRemovalSchema = lazySchema(() =>
	z
		.object({
			member: userSchema,
			dryRun: z.boolean().describe("true: nothing changed; this is what would."),
			removed: z.boolean(),
			revokedKeyIds: z.array(id).describe("The member's API keys, revoked by the removal."),
			disabledWebhookIds: z
				.array(id)
				.describe("The member's webhook subscriptions, disabled by the removal."),
		})
		.meta({ id: "MemberRemoval" }),
);
export type MemberRemoval = z.infer<typeof memberRemovalSchema>;

export const bulkCommentsResultSchema = lazySchema(() =>
	z
		.object({
			dryRun: z.boolean(),
			created: z.array(commentSchema),
			resolved: z.array(commentSchema),
			reopened: z.array(commentSchema),
			deleted: z.array(id).describe("Every comment id deleted, replies included."),
		})
		.meta({ id: "BulkCommentsResult" }),
);
export type BulkCommentsResult = z.infer<typeof bulkCommentsResultSchema>;

export const SEARCH_TYPES = [
	"folders",
	"videos",
	"comments",
	"transcripts",
	"frames",
	"speech",
	"shots",
] as const;
export type SearchType = (typeof SEARCH_TYPES)[number];
/** Media index types (shared/operations/media-index.ts): only searched when `types` names them. */
export const MEDIA_SEARCH_TYPES = ["frames", "speech", "shots"] as const satisfies readonly SearchType[];

export const searchHitSchema = lazySchema(() =>
	z
		.object({
			type: z.enum(["folder", "video", "comment", "transcript", "frame", "speech", "shot"]),
			id: id.describe(
				"The folder, video or comment id; for transcript, frame, speech and shot hits, the video id.",
			),
			title: z.string().describe("Folder name or video title."),
			snippet: z.string().nullable().describe("The matching text, trimmed around the match."),
			t: seconds
				.nullable()
				.describe(
					"Seconds into the video, for comment and transcript hits; range start for frame, speech and shot hits.",
				),
			path: z
				.array(breadcrumbSchema)
				.describe("Folder path, root first. view=compact: only the last entry (the folder the hit is in)."),
			kind: z
				.enum(VIDEO_KINDS)
				.optional()
				.describe("view=compact: the video's kind, for video, comment, transcript and media hits."),
			folder: folderSchema.optional(),
			video: videoSummarySchema.optional(),
			comment: commentSchema.optional(),
			// Media index hits (types frames, speech, shots): one merged time range per match in a clip.
			videoId: id
				.optional()
				.describe("Frame, speech and shot hits: the video; view=compact: also comment and transcript hits."),
			end: seconds.optional().describe("Frame, speech and shot hits: end of the matching range, seconds."),
			score: z
				.number()
				.optional()
				.describe(
					"Frame, speech and shot hits: relevance, higher is better (similarity; 1 for a person tag).",
				),
			source: z
				.enum(["visual", "speech", "tag", "person"])
				.optional()
				.describe("What matched: the picture, the spoken words, a tag, or a person tag."),
			thumbnailUrl: z
				.string()
				.nullable()
				.optional()
				.describe("Frame, speech and shot hits: a signed still near the match (6 hours), or null."),
			shotId: id
				.nullable()
				.optional()
				.describe("Frame and shot hits: the shot (PATCH /shots/:shotId to tag it)."),
		})
		.meta({ id: "SearchHit" }),
);
export type SearchHit = z.infer<typeof searchHitSchema>;

export const uploadSchema = lazySchema(() =>
	z
		.object({
			uploadId: id,
			videoId: id,
			role: z.enum(FILE_ROLES),
			key: z.string().describe("Object key in storage."),
			sizeBytes: z.number().int(),
			partSizeBytes: z.number().int(),
			partCount: z.number().int(),
		})
		.meta({ id: "Upload" }),
);
export type Upload = z.infer<typeof uploadSchema>;

export const uploadPartSchema = lazySchema(() =>
	z.object({
		partNumber: z.number().int(),
		etag: z.string(),
		sizeBytes: z.number().int(),
	}),
);
export const signedPartSchema = lazySchema(() => z.object({ partNumber: z.number().int(), url: z.string() }));

export const downloadSchema = lazySchema(() =>
	z.object({ url: z.string(), filename: z.string(), expiresAt: epochMs }),
);
export type DownloadResponse = z.infer<typeof downloadSchema>;

/** Cloud playback remains backward compatible with token-only Mux responses. */
export const playbackSessionSchema = lazySchema(() =>
	z
		.union([
			z.object({
				provider: z.literal("mux").optional(),
				playbackId: z.string(),
				playbackToken: z.string(),
				thumbnailToken: z.string(),
				storyboardToken: z.string(),
				maxResolution: z.enum(RESOLUTION_TIERS),
				expiresAt: epochMs,
			}),
			z.object({
				provider: z.literal("local"),
				src: z.string().regex(/^\/api\/[^\\\s]*$/),
				thumbnailUrl: z.string().regex(/^\/api\/[^\\\s]*$/),
				contentType: z.literal("video/mp4"),
				maxResolution: z.enum(RESOLUTION_TIERS),
				expiresAt: epochMs,
			}),
		])
		.meta({ id: "PlaybackSession" }),
);
export type PlaybackSession = z.infer<typeof playbackSessionSchema>;
export type MuxPlaybackSession = Exclude<PlaybackSession, { provider: "local" }>;

export const frameSchema = lazySchema(() =>
	z.object({ url: z.string(), timeSeconds: seconds, expiresAt: epochMs }).meta({ id: "Frame" }),
);
export type FrameResponse = z.infer<typeof frameSchema>;
export const framesSchema = lazySchema(() => z.object({ frames: z.array(frameSchema) }));
export type FramesResponse = z.infer<typeof framesSchema>;
export const storyboardSchema = lazySchema(() =>
	z.object({ imageUrl: z.string(), vttUrl: z.string(), expiresAt: epochMs }),
);
export type StoryboardResponse = z.infer<typeof storyboardSchema>;
export const transcriptCueSchema = lazySchema(() =>
	z.object({ start: seconds, end: seconds, text: z.string(), speaker: z.string().optional() }),
);
export type TranscriptCue = z.infer<typeof transcriptCueSchema>;
export const transcriptSchema = lazySchema(() =>
	z
		.object({
			status: z.enum(["ready", "preparing", "unavailable"]),
			language: z.string().nullable(),
			cues: z.array(transcriptCueSchema),
			revision: z.string().optional(),
			text: z.string(),
		})
		.meta({ id: "Transcript" }),
);
export type TranscriptResponse = z.infer<typeof transcriptSchema>;

// ---------------------------------------------------------------------------
// Request bodies (the Worker validates with these exact schemas)

export const MAX_FILE_SIZE_BYTES = 250 * 1024 ** 3; // 250 GiB
export const PART_SIZE_BYTES = 64 * 1024 ** 2; // 64 MiB; 90 GB is ~1,350 parts
/** R2's part size limits (every part but the last); a start request may choose any size between. */
export const MIN_PART_SIZE_BYTES = 5 * 1024 ** 2;
export const MAX_PART_SIZE_BYTES = 5 * 1024 ** 3;
/** R2 (like S3) allows at most 10,000 parts. */
export const MAX_UPLOAD_PARTS = 10_000;
/** PUT /videos/:id/files/:role takes the whole file in one request up to this size. */
export const MAX_PUT_UPLOAD_BYTES = 100 * 1024 ** 2;

const folderName = lazySchema(() => z.string().trim().min(1).max(120));
const folderDescription = lazySchema(() => z.string().trim().max(2000).nullable());
const videoTitle = lazySchema(() => z.string().trim().min(1).max(200));
const videoDescription = lazySchema(() => z.string().trim().max(5000).nullable());
export const variantName = lazySchema(() => z.string().trim().min(1).max(60));
const sha256Hex = lazySchema(() => z.string().regex(/^[0-9a-fA-F]{64}$/, "Use 64 hex characters."));

export const createFolderBody = lazySchema(() =>
	z.object({
		name: folderName.describe("Folder name, 1 to 120 characters."),
		parentId: id
			.min(1)
			.nullable()
			.optional()
			.describe("Parent folder id; null or omitted for the top level."),
		description: folderDescription.optional().describe("Up to 2000 characters."),
	}),
);

export const updateFolderBody = lazySchema(() =>
	z.object({
		name: folderName.optional().describe("New name."),
		parentId: id
			.min(1)
			.nullable()
			.optional()
			.describe("Move under this folder; null moves it to the top level."),
		description: folderDescription.optional().describe("New description; null clears it."),
	}),
);

export const createVideoBody = lazySchema(() =>
	z.object({
		folderId: id.min(1).describe("The folder to create it in."),
		kind: z.enum(VIDEO_KINDS).describe("cut for an edit under review; raw for camera footage."),
		title: videoTitle.describe("Title, 1 to 200 characters."),
		description: videoDescription.optional().describe("Up to 5000 characters."),
		resolutionTier: z
			.enum(RESOLUTION_TIERS)
			.default("1080p")
			.describe("Encode tier: 1080p (default) or 2160p (4K; costs more; only for 4K files)."),
		variant: variantName
			.optional()
			.describe("Name the first version's variant, e.g. Warm. Omit for an unlabelled video."),
	}),
);

/** POST /videos/:id/versions: a new version on top of this video's stack. */
export const createVersionBody = lazySchema(() =>
	z.object({
		title: videoTitle.optional().describe("Defaults to the stack head's title."),
		description: videoDescription.optional(),
		resolutionTier: z.enum(RESOLUTION_TIERS).optional().describe("Defaults to the stack head's tier."),
		variant: variantName.optional().describe("Label the new version's first variant."),
	}),
);

/** POST /videos/:id/variants: a sibling at the same version number. */
export const createVariantBody = lazySchema(() =>
	z.object({
		variant: variantName.describe(
			'Name of the new alternative, e.g. "Steel blue". Unique within the version.',
		),
		title: videoTitle.optional().describe("Defaults to this video's title."),
		description: videoDescription.optional(),
		resolutionTier: z.enum(RESOLUTION_TIERS).optional().describe("Defaults to this video's tier."),
	}),
);

export const updateVideoBody = lazySchema(() =>
	z.object({
		title: videoTitle.optional(),
		metadata: z
			.record(z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/), z.string().trim().min(1).max(500))
			.optional()
			.describe("Replace custom values by field id. Send an empty object to clear."),
		description: videoDescription.optional().describe("null clears it."),
		workflowStatus: z
			.enum(WORKFLOW_STATUSES)
			.optional()
			.describe("review, rework (changes requested) or done (approved)."),
		folderId: id.min(1).optional().describe("Move to this folder. The whole stack moves together."),
		variant: variantName.nullable().optional().describe("Rename this variant; null makes it unlabelled."),
		picked: z
			.boolean()
			.optional()
			.describe("true picks this variant for its version (unpicking its siblings); false unpicks it."),
		thumbnailTimeSeconds: z
			.number()
			.min(0)
			.nullable()
			.optional()
			.describe("Poster frame time in seconds; null resets it."),
	}),
);

export const bulkUpdateVideosBody = lazySchema(() =>
	z.object({
		ids: z.array(id.min(1)).min(1).max(100).describe("Videos to change, 1 to 100."),
		patch: updateVideoBody
			.pick({ title: true, description: true, workflowStatus: true, folderId: true })
			.describe("Fields to set on every video, as in PATCH /videos/:id."),
	}),
);

export const reorderVersionsBody = lazySchema(() =>
	z.object({
		order: z
			.array(id.min(1))
			.min(1)
			.max(500)
			.describe("Every version of the stack once, oldest first, each named by any one of its video ids."),
	}),
);

export const setLinksBody = lazySchema(() =>
	z.object({
		videoIds: z.array(id).max(500).describe("The complete list; it replaces the current links."),
	}),
);

export const startUploadBody = lazySchema(() =>
	z.object({
		filename: z.string().min(1).max(500).describe("The file's name, e.g. interview.mov."),
		contentType: z.string().min(1).max(200).describe("MIME type, e.g. video/quicktime."),
		sizeBytes: z
			.number()
			.int()
			.positive()
			.max(MAX_FILE_SIZE_BYTES)
			.describe("Exact size in bytes (up to 250 GiB)."),
		width: z.number().int().positive().max(16_384).optional().describe("Pixel width, if known (ffprobe)."),
		height: z.number().int().positive().max(16_384).optional().describe("Pixel height, if known."),
		camera: cameraMetadataSchema
			.optional()
			.describe("Camera metadata, e.g. parsed from a Sony XML sidecar (shared/camera.ts)."),
		partSizeBytes: z
			.number()
			.int()
			.min(MIN_PART_SIZE_BYTES)
			.max(MAX_PART_SIZE_BYTES)
			.optional()
			.describe(
				`Part size in bytes, 5 MiB to 5 GiB, at most ${MAX_UPLOAD_PARTS} parts; default 64 MiB. Smaller parts let a small file go up on several connections at once.`,
			),
	}),
);

export const signPartsBody = lazySchema(() =>
	z.object({
		partNumbers: z
			.array(z.number().int().min(1).max(10_000))
			.min(1)
			.max(100)
			.describe("1-based part numbers, up to 100 per call."),
	}),
);

export const completeUploadBody = lazySchema(() =>
	z.object({
		parts: z
			.array(z.object({ partNumber: z.number().int().min(1), etag: z.string().min(1) }))
			.min(1)
			.describe("Every part once, with the ETag its PUT returned."),
		sha256: sha256Hex
			.optional()
			.describe("Hex SHA-256 of the whole file, stored for later checks (not verified for multipart)."),
		camera: cameraMetadataSchema
			.optional()
			.describe("Camera metadata; replaces what the upload started with."),
	}),
);

export const importFileBody = lazySchema(() =>
	z.object({
		url: z
			.url({ protocol: /^https$/ })
			.describe("Public https URL that serves the file (redirects are followed, up to 5)."),
		filename: z.string().min(1).max(500).optional().describe("Defaults to the URL's last path segment."),
		contentType: z.string().min(1).max(200).optional().describe("Defaults to the response's Content-Type."),
		sizeBytes: z
			.number()
			.int()
			.positive()
			.max(MAX_FILE_SIZE_BYTES)
			.optional()
			.describe("Expected size; the import fails if the download differs."),
		sha256: sha256Hex.optional().describe("Expected hex SHA-256; the import fails if the bytes differ."),
	}),
);

export const reprocessBody = lazySchema(() =>
	z.object({
		resolutionTier: z
			.enum(RESOLUTION_TIERS)
			.describe("2160p is refused (409 source_not_4k) for files of 1080 lines or fewer."),
	}),
);

/** A time in the one timecode grammar (shared/timecode.ts); frames need the video's frame rate. */
export const timecodeString = lazySchema(() => z.string().regex(TIMECODE_PATTERN, `Use ${TIMECODE_FORMS}.`));

export const createCommentBody = lazySchema(() =>
	z.object({
		videoId: id.min(1).describe("The video (one version or variant) the note is on."),
		text: z.string().trim().min(1).max(10_000).describe("Plain text, 1 to 10,000 characters."),
		timestampSeconds: z
			.number()
			.min(0)
			.optional()
			.describe("Seconds from the start. Give this or timecode; replies default to the parent's."),
		timecode: timecodeString.optional().describe("Instead of timestampSeconds, e.g. 00:01:02:12."),
		parentId: id.min(1).nullable().optional().describe("Reply to this comment."),
		range: timeRangeSchema
			.optional()
			.describe("A span instead of a moment; timestampSeconds defaults to its start."),
		annotation: annotationSchema
			.optional()
			.describe(`A drawing on the frame (shared/annotations.ts), at most ${MAX_ANNOTATION_BYTES} bytes.`),
		attachmentIds: z
			.array(id.min(1))
			.max(MAX_ATTACHMENTS_PER_COMMENT)
			.optional()
			.describe(
				`Files to put on the comment, in order: attachments you uploaded to this video and completed (POST /videos/:videoId/attachments), not yet on a comment. At most ${MAX_ATTACHMENTS_PER_COMMENT}.`,
			),
	}),
);

export const updateCommentBody = lazySchema(() =>
	z.object({
		text: z.string().trim().min(1).max(10_000).optional().describe("New text (author only)."),
		resolved: z
			.boolean()
			.optional()
			.describe("true resolves the thread, false reopens it (needs comments:resolve)."),
		range: timeRangeSchema
			.nullable()
			.optional()
			.describe("New span; null makes it a moment again (author only)."),
		annotation: annotationSchema
			.nullable()
			.optional()
			.describe("New drawing; null removes it (author only)."),
	}),
);

export const bulkCommentsBody = lazySchema(() =>
	z
		.object({
			create: z
				.array(createCommentBody.omit({ attachmentIds: true }))
				.max(100)
				.optional()
				.describe(
					"Comments to post, in order (needs comments:write). Attachments go through POST /comments.",
				),
			resolve: z
				.array(id.min(1))
				.max(500)
				.optional()
				.describe("Comment ids to resolve (needs comments:resolve)."),
			reopen: z
				.array(id.min(1))
				.max(500)
				.optional()
				.describe("Comment ids to reopen (needs comments:resolve)."),
			delete: z
				.array(id.min(1))
				.max(500)
				.optional()
				.describe("Comment ids to delete with their replies (needs comments:delete)."),
		})
		.refine(
			(b) =>
				(b.create?.length ?? 0) +
					(b.resolve?.length ?? 0) +
					(b.reopen?.length ?? 0) +
					(b.delete?.length ?? 0) >
				0,
			{ message: "Give at least one of create, resolve, reopen or delete." },
		),
);

export const updateTeamBody = lazySchema(() =>
	z.object({
		name: z.string().trim().min(1).max(120).describe("New team name."),
	}),
);

export const updateMemberBody = lazySchema(() =>
	z.object({
		role: z.enum(ROLES).describe("admin, member (can upload and edit) or viewer (can watch and comment)."),
	}),
);

// ---------------------------------------------------------------------------
// Realtime (web app sockets; signals, not data)

export type PresenceViewer = {
	connectionId: string;
	user: UserSummary;
	playheadSeconds: number;
	isPlaying: boolean;
};

/** Server -> client messages on /api/rooms/video/:videoId. */
export type VideoRoomServerMessage =
	| { type: "presence"; viewers: PresenceViewer[] }
	| { type: "video.changed"; videoId: string }
	| { type: "comments.changed"; videoId: string };

/** Client -> server messages on /api/rooms/video/:videoId. */
export type VideoRoomClientMessage = { type: "playhead"; playheadSeconds: number; isPlaying: boolean };

/** Server -> client messages on /api/rooms/team. */
export type TeamRoomServerMessage =
	| { type: "folder.changed"; folderId: string | null }
	| { type: "video.changed"; videoId: string; folderId: string }
	| { type: "team.changed"; teamId: string };

/** TanStack Query keys. A realtime signal invalidates the matching key. */
export const QUERY_KEYS = {
	whoami: () => ["whoami"] as const,
	team: () => ["team"] as const,
	members: () => ["members"] as const,
	folders: (parent: string | null) => ["folders", parent] as const,
	folder: (folderId: string) => ["folder", folderId] as const,
	video: (videoId: string) => ["video", videoId] as const,
	videos: (filters: string) => ["videos", filters] as const,
	comments: (filters: string) => ["comments", filters] as const,
	playback: (videoId: string, maxResolution: string) => ["playback", videoId, maxResolution] as const,
	search: (q: string) => ["search", q] as const,
} as const;
