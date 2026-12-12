// Registry entries for comment attachments: images, PDFs and short reference
// clips on a comment. Upload first (start, PUT to storage, complete), then post
// the comment with attachmentIds, or attach to an existing comment when
// completing. Handlers: apps/worker/api/attachments.ts.
import { z } from "zod";
import {
	ATTACHMENT_CONTENT_TYPES,
	type CommentAttachment,
	commentAttachmentSchema,
	listOf,
	MAX_ATTACHMENT_BYTES,
	MAX_ATTACHMENTS_PER_COMMENT,
	userSummarySchema,
} from "../contract.ts";
import { lazySchema } from "../lazy.ts";
import type { Operation } from "../operations.ts";
import { pageQuery } from "../query.ts";
import { EX_COMMENT, EX_USER_SUMMARY, EX_VIDEO, exError, T0 } from "./examples.ts";

/** Files up to this size upload with one presigned PUT; larger ones as multipart parts of this size. */
export const ATTACHMENT_PART_SIZE_BYTES = 64 * 1024 ** 2;
/** How long upload and download URLs stay valid. */
export const ATTACHMENT_URL_TTL_SECONDS = 60 * 60;
/** Unlinked attachments (never put on a comment) are deleted after this long. */
export const ATTACHMENT_PENDING_TTL_MS = 24 * 3_600_000;

const MB = 1024 ** 2;
const TYPES = Object.keys(ATTACHMENT_CONTENT_TYPES).join(", ");
const LIMITS = `images ${MAX_ATTACHMENT_BYTES.image / MB} MB, PDFs ${MAX_ATTACHMENT_BYTES.pdf / MB} MB, clips ${MAX_ATTACHMENT_BYTES.video / MB} MB`;

export const ATTACHMENT_STATUSES = ["uploading", "ready"] as const;

export const attachmentSchema = lazySchema(() =>
	commentAttachmentSchema
		.extend({
			videoId: z.string(),
			commentId: z.string().nullable().describe("The comment it is on; null until it is attached."),
			status: z
				.enum(ATTACHMENT_STATUSES)
				.describe("uploading until POST /attachments/:attachmentId/complete, then ready."),
			uploadedBy: userSummarySchema,
			createdAt: z.number().int(),
			url: z
				.string()
				.nullable()
				.describe("Signed URL to view the file (inline, its declared content type); null while uploading."),
			downloadUrl: z
				.string()
				.nullable()
				.describe("Signed URL that downloads the file under its filename; null while uploading."),
			expiresAt: z.number().int().nullable().describe("When url and downloadUrl stop working (epoch ms)."),
		})
		.meta({ id: "Attachment" }),
);
export type Attachment = z.infer<typeof attachmentSchema>;

export const attachmentUploadSchema = lazySchema(() =>
	z
		.object({
			method: z
				.enum(["put", "multipart"])
				.describe(
					`put: send the whole file in one PUT to url. multipart (files over ${ATTACHMENT_PART_SIZE_BYTES / MB} MB): PUT each part to its URL and pass every part's ETag to complete.`,
				),
			url: z.string().nullable().describe("method put: the presigned PUT URL."),
			partSizeBytes: z.number().int().describe("Every part but the last is exactly this size."),
			parts: z
				.array(z.object({ partNumber: z.number().int(), url: z.string() }))
				.describe("method multipart: a presigned PUT URL per part; empty for put."),
			expiresAt: z.number().int().describe("When the URLs stop working (epoch ms); start again after that."),
		})
		.meta({ id: "AttachmentUpload" }),
);
export type AttachmentUpload = z.infer<typeof attachmentUploadSchema>;

export const createAttachmentBody = lazySchema(() =>
	z.object({
		filename: z.string().trim().min(1).max(300).describe("The file's name, e.g. reference.png."),
		contentType: z.string().trim().min(1).max(100).describe(`One of: ${TYPES}.`),
		sizeBytes: z.number().int().positive().describe(`Exact size in bytes. Limits: ${LIMITS}.`),
		width: z.number().int().min(1).max(65_535).optional().describe("Pixels, if known (images and clips)."),
		height: z.number().int().min(1).max(65_535).optional(),
		durationSeconds: z.number().min(0).optional().describe("Clips: length in seconds, if known."),
	}),
);

export const completeAttachmentBody = lazySchema(() =>
	z.object({
		parts: z
			.array(z.object({ partNumber: z.number().int().min(1), etag: z.string().min(1) }))
			.min(1)
			.optional()
			.describe("method multipart only: every part once, with the ETag its PUT returned."),
		commentId: z
			.string()
			.min(1)
			.optional()
			.describe(
				"Attach to this existing comment (yours, on the same video). Omit to attach when posting with POST /comments attachmentIds.",
			),
	}),
);

const videoParams = lazySchema(() =>
	z.object({ videoId: z.string().min(1).describe("The video the comment is on.") }),
);
const attachmentParams = lazySchema(() =>
	z.object({
		attachmentId: z
			.string()
			.min(1)
			.describe("The attachment's id (Attachment.id or Comment.attachments[].id)."),
	}),
);

const listQuery = lazySchema(() =>
	z.object({
		comment: z.string().min(1).optional().describe("Only the attachments on this comment."),
		...pageQuery,
	}),
);

// ---------------------------------------------------------------------------
// Examples

const EX_META: CommentAttachment = {
	id: "att_ref1",
	kind: "image",
	filename: "logo-reference.png",
	contentType: "image/png",
	sizeBytes: 482_113,
	width: 1920,
	height: 1080,
	durationSeconds: null,
};
const EX_URL = `https://acct.r2.cloudflarestorage.com/kinema/attachments/${EX_VIDEO.id}/${EX_META.id}/logo-reference.png`;
const EX_ATTACHMENT: Attachment = {
	...EX_META,
	videoId: EX_VIDEO.id,
	commentId: EX_COMMENT.id,
	status: "ready",
	uploadedBy: EX_USER_SUMMARY,
	createdAt: T0 - 310_000,
	url: `${EX_URL}?response-content-type=image%2Fpng&X-Amz-Expires=3600&X-Amz-Signature=…`,
	downloadUrl: `${EX_URL}?response-content-disposition=attachment…&X-Amz-Signature=…`,
	expiresAt: T0 + 3_600_000,
};
const EX_PENDING: Attachment = {
	...EX_ATTACHMENT,
	commentId: null,
	status: "uploading",
	url: null,
	downloadUrl: null,
	expiresAt: null,
};

// ---------------------------------------------------------------------------

export const ATTACHMENT_OPERATIONS = [
	{
		id: "attachments.create",
		method: "POST",
		path: "/videos/:videoId/attachments",
		scope: "comments:write",
		access: "path",
		summary: "Start uploading a file to attach to a comment",
		description: `Step 1 of attaching a file (an image, a PDF or a short reference clip) to a comment on this video. Returns the attachment (status uploading) and where to send the bytes: method put is one presigned PUT of the whole file to upload.url (curl -T file "<url>"); files over ${ATTACHMENT_PART_SIZE_BYTES / MB} MB are multipart, one PUT per part URL, keeping each response's ETag. Then POST /attachments/:attachmentId/complete, and post the comment with attachmentIds (or pass commentId to complete to attach to an existing comment of yours). Accepted types: ${TYPES}; limits: ${LIMITS}; at most ${MAX_ATTACHMENTS_PER_COMMENT} per comment. URLs last an hour; attachments never put on a comment are deleted after a day.`,
		params: videoParams,
		body: createAttachmentBody,
		status: 201,
		response: lazySchema(() => z.object({ attachment: attachmentSchema, upload: attachmentUploadSchema })),
		events: [],
		errors: ["invalid_attachment", "storage_error"],
		examples: [
			{
				params: { videoId: EX_VIDEO.id },
				body: {
					filename: "logo-reference.png",
					contentType: "image/png",
					sizeBytes: 482_113,
					width: 1920,
					height: 1080,
				},
				response: {
					status: 201,
					body: {
						attachment: EX_PENDING,
						upload: {
							method: "put",
							url: `${EX_URL}?X-Amz-Expires=3600&X-Amz-Signature=…`,
							partSizeBytes: ATTACHMENT_PART_SIZE_BYTES,
							parts: [],
							expiresAt: T0 + 3_600_000,
						},
					},
				},
			},
			{
				title: "Not a supported type",
				params: { videoId: EX_VIDEO.id },
				body: { filename: "notes.docx", contentType: "application/msword", sizeBytes: 20_000 },
				response: {
					status: 400,
					body: exError("invalid_attachment", "application/msword can't be attached."),
				},
			},
		],
	},
	{
		id: "attachments.complete",
		method: "POST",
		path: "/attachments/:attachmentId/complete",
		scope: "comments:write",
		access: "path",
		summary: "Finish an attachment upload, optionally attaching it to a comment",
		description:
			"Step 2: checks the bytes reached storage with the declared size (400 incomplete_upload otherwise; upload again and retry) and marks the attachment ready. For multipart, send every part's ETag. With commentId it is attached to that comment at once (yours, on the same video) and comment.attachment.added is emitted; without, pass its id in POST /comments attachmentIds. Completing a ready attachment again is safe (and can attach it, if it isn't on a comment yet).",
		params: attachmentParams,
		body: completeAttachmentBody,
		status: 200,
		response: lazySchema(() => z.object({ attachment: attachmentSchema })),
		events: ["comment.attachment.added"],
		bodyRules: { comments: [{ field: "commentId", action: "attach a file to a comment" }] },
		errors: ["incomplete_upload", "invalid_attachment", "forbidden", "storage_error"],
		examples: [
			{
				params: { attachmentId: EX_META.id },
				body: {},
				response: { status: 200, body: { attachment: { ...EX_ATTACHMENT, commentId: null } } },
			},
			{
				title: "Attach to an existing comment",
				params: { attachmentId: EX_META.id },
				body: { commentId: EX_COMMENT.id },
				response: { status: 200, body: { attachment: EX_ATTACHMENT } },
			},
		],
	},
	{
		id: "attachments.list",
		method: "GET",
		path: "/videos/:videoId/attachments",
		scope: "comments:read",
		access: "path",
		summary: "List the files on a video's comments, with signed URLs",
		description:
			"Every file on the video's comments (comment= narrows to one comment), oldest comment first and in each comment's order, with signed url (view) and downloadUrl (save) valid for an hour. Comments themselves carry only attachments' metadata (Comment.attachments), so call this once per video page or agent task rather than per comment. Unfinished uploads aren't listed.",
		params: videoParams,
		query: listQuery,
		status: 200,
		response: lazySchema(() => listOf(attachmentSchema)),
		events: [],
		examples: [
			{
				params: { videoId: EX_VIDEO.id },
				query: { comment: EX_COMMENT.id },
				response: { status: 200, body: { data: [EX_ATTACHMENT], nextCursor: null } },
			},
		],
	},
	{
		id: "attachments.get",
		method: "GET",
		path: "/attachments/:attachmentId",
		scope: "comments:read",
		access: "path",
		summary: "Get one attachment with fresh signed URLs",
		description:
			"One attachment by id (from Comment.attachments), with signed url and downloadUrl valid for an hour. Use it to refresh an expired URL or to fetch a single file an agent needs to look at.",
		params: attachmentParams,
		status: 200,
		response: lazySchema(() => z.object({ attachment: attachmentSchema })),
		events: [],
		examples: [
			{
				params: { attachmentId: EX_META.id },
				response: { status: 200, body: { attachment: EX_ATTACHMENT } },
			},
		],
	},
	{
		id: "attachments.delete",
		method: "DELETE",
		path: "/attachments/:attachmentId",
		scope: "comments:write",
		access: "path",
		summary: "Remove a file from a comment and delete it",
		description:
			"Deletes the attachment and its stored file: the uploader's own, or any as an admin. An unfinished upload is cancelled. Emits comment.attachment.removed when it was on a comment. Deleting a comment (or its video) deletes its attachments too.",
		params: attachmentParams,
		status: 200,
		response: lazySchema(() =>
			z.object({ id: z.string(), deleted: z.literal(true), commentId: z.string().nullable() }),
		),
		events: ["comment.attachment.removed"],
		errors: ["forbidden"],
		examples: [
			{
				params: { attachmentId: EX_META.id },
				response: { status: 200, body: { id: EX_META.id, deleted: true, commentId: EX_COMMENT.id } },
			},
		],
	},
] as const satisfies readonly Operation[];
