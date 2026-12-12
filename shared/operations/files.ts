// Registry entries for a video's files (the original and the review copy),
// the three ways to get bytes in (multipart, one PUT, import from a URL),
// downloads, and the media an agent reads instead of downloading: playback
// sessions, frames, storyboards and transcripts. Routes: apps/worker/api/files.ts,
// apps/worker/api/imports.ts, apps/worker/api/playback.ts, apps/worker/api/agent-media.ts.

import { z } from "zod";
import {
	completeUploadBody,
	downloadSchema,
	FILE_ROLES,
	fileMatchSchema,
	framesSchema,
	importFileBody,
	listOf,
	MAX_FILE_SIZE_BYTES,
	MAX_PART_SIZE_BYTES,
	MAX_PUT_UPLOAD_BYTES,
	MAX_SHA256_LOOKUP,
	MAX_UPLOAD_PARTS,
	MIN_PART_SIZE_BYTES,
	PART_SIZE_BYTES,
	playbackSessionSchema,
	RESOLUTION_TIERS,
	reprocessBody,
	signedPartSchema,
	signPartsBody,
	startUploadBody,
	storyboardSchema,
	transcriptSchema,
	uploadPartSchema,
	uploadSchema,
	videoFileSchema,
	videoSchema,
} from "../contract.ts";
import { lazySchema } from "../lazy.ts";
import type { Operation } from "../operations.ts";
import { pageQuery } from "../query.ts";
import { EX_NEW_VIDEO, EX_RAW, EX_VIDEO, exError, exFile, T0 } from "./examples.ts";

// ---------------------------------------------------------------------------
// Limits the routes share with the docs

/** Frames per GET /videos/:videoId/frames call. */
export const MAX_FRAME_COUNT = 60;
export const DEFAULT_FRAME_COUNT = 12;
export const MAX_FRAME_WIDTH = 1920;
export const DEFAULT_FRAME_WIDTH = 1280;
/** Redirects an import follows (each hop re-checked). */
export const MAX_IMPORT_REDIRECTS = 5;

const MB = 1024 ** 2;

// ---------------------------------------------------------------------------
// Params and queries

const videoId = lazySchema(() => z.string().min(1).describe("The video's id."));
const role = lazySchema(() =>
	z
		.enum(FILE_ROLES)
		.describe("Which file: source (the original, full quality) or proxy (a smaller review copy)."),
);
const uploadId = lazySchema(() =>
	z
		.string()
		.min(1)
		.describe(
			"The upload's id: Upload.uploadId, or VideoFile.uploadId while a file is uploading or importing.",
		),
);

const videoParams = lazySchema(() => z.object({ videoId }));
const fileParams = lazySchema(() => z.object({ videoId, role }));
const uploadParams = lazySchema(() => z.object({ uploadId }));

const sha256Hex = lazySchema(() => z.string().regex(/^[0-9a-fA-F]{64}$/, "Use 64 hex characters."));

const putQuery = lazySchema(() =>
	z.object({
		filename: z
			.string()
			.min(1)
			.max(500)
			.optional()
			.describe("The file's name, e.g. interview.mov. Defaults to the role."),
		sha256: sha256Hex
			.optional()
			.describe("Hex SHA-256 of the body. Storage verifies it and refuses the upload (400) on a mismatch."),
	}),
);

const sha256List = new RegExp(`^[0-9a-f]{64}(,[0-9a-f]{64}){0,${MAX_SHA256_LOOKUP - 1}}$`);

const lookupQuery = lazySchema(() =>
	z.object({
		sha256: z
			.string()
			.regex(
				sha256List,
				`Use 1 to ${MAX_SHA256_LOOKUP} comma-separated SHA-256s, each 64 lowercase hex characters.`,
			)
			.describe(
				`Hex SHA-256s to look for: 1 to ${MAX_SHA256_LOOKUP}, comma-separated, each 64 lowercase hex characters.`,
			),
		role: z
			.enum(FILE_ROLES)
			.optional()
			.describe("Only this file: source (the original) or proxy (the review copy). Default: both."),
		...pageQuery,
	}),
);

const playbackQuery = lazySchema(() =>
	z.object({
		maxResolution: z
			.enum(RESOLUTION_TIERS)
			.default("1080p")
			.describe(
				"Highest rendition the tokens unlock: 1080p (default) or 2160p (only for 2160p-tier videos).",
			),
	}),
);

const framesQuery = lazySchema(() =>
	z.object({
		t: z
			.string()
			.max(2000)
			.optional()
			.describe(
				`Seconds into the video: one (t=12.5) or a comma list (t=1,5,9.25), at most ${MAX_FRAME_COUNT}. Clamped to the duration. Give t or count, not both.`,
			),
		count: z.coerce
			.number()
			.int()
			.min(1)
			.max(MAX_FRAME_COUNT)
			.optional()
			.describe(
				`Evenly spaced frames, 1 to ${MAX_FRAME_COUNT}; default ${DEFAULT_FRAME_COUNT} when t is absent. Each is the midpoint of an equal slice, so never the very first or last frame.`,
			),
		width: z.coerce
			.number()
			.int()
			.min(1)
			.max(MAX_FRAME_WIDTH)
			.default(DEFAULT_FRAME_WIDTH)
			.describe(`Image width in pixels, 1 to ${MAX_FRAME_WIDTH}. Default ${DEFAULT_FRAME_WIDTH}.`),
	}),
);

const transcriptQuery = lazySchema(() =>
	z.object({
		edited: z
			.literal("1")
			.optional()
			.describe("Return only saved corrections, or unavailable when there are none."),
		format: z
			.enum(["json", "vtt", "srt", "text"])
			.default("json")
			.describe(
				"json (default): cues with start/end seconds. vtt or srt: a subtitle file. text: one paragraph. Until the transcript is ready every format answers with the JSON status.",
			),
		from: z.coerce.number().min(0).optional().describe("Only cues that end after this many seconds."),
		to: z.coerce.number().min(0).optional().describe("Only cues that start before this many seconds."),
	}),
);

// ---------------------------------------------------------------------------
// Example values

const EX_UPLOAD_ID = "2~iCw8sJ0rTq6WbJm1h5Gd0T7q";
const EX_SHA_A = "9f2c4e1a7b3d5c8e0f1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f70";
const EX_SHA_B = "0d1e2f3a4b5c6d7e8f9001a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6";
const EX_KEY = `raw/${EX_NEW_VIDEO.id}/source/interview_a.mov`;
const EX_SIZE = 3 * PART_SIZE_BYTES + 1_234_567;

const exUpload = {
	uploadId: EX_UPLOAD_ID,
	videoId: EX_NEW_VIDEO.id,
	role: "source" as const,
	key: EX_KEY,
	sizeBytes: EX_SIZE,
	partSizeBytes: PART_SIZE_BYTES,
	partCount: 4,
};

const uploadingSource = {
	...exFile("source", false),
	status: "uploading" as const,
	method: "multipart" as const,
	filename: "interview_a.mov",
	contentType: "video/quicktime",
	sizeBytes: EX_SIZE,
	uploadedBytes: Math.round(EX_SIZE / 2),
	uploadedFraction: 0.5,
	uploadId: EX_UPLOAD_ID,
};

const readySource = (method: "multipart" | "put" | "import", sizeBytes: number) => ({
	...exFile("source"),
	method,
	filename: "interview_a.mov",
	contentType: "video/quicktime",
	sizeBytes,
	width: null,
	height: null,
});

const EX_PROCESSING = {
	...EX_NEW_VIDEO,
	status: "processing" as const,
	source: readySource("multipart", EX_SIZE),
	updatedAt: T0 + 60_000,
	etag: String(T0 + 60_000),
};

const EX_IMPORTING = {
	...EX_NEW_VIDEO,
	source: {
		...exFile("source", false),
		status: "uploading" as const,
		method: "import" as const,
		filename: "interview_a.mov",
		sizeBytes: 2_147_483_648,
		uploadedBytes: 0,
		uploadedFraction: 0,
		importUrl: "https://media.example.com/shoots/interview_a.mov",
		uploadId: "imp_6f1d0c2e-4a3b-4f7e-9d2c-8b5a1e0f3c7d",
	},
};

const signedUrl = (n: number) =>
	`https://acct.r2.cloudflarestorage.com/kinema/${EX_KEY}?partNumber=${n}&uploadId=${EX_UPLOAD_ID}&X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Expires=3600&X-Amz-Signature=…`;

const EX_PLAYBACK_ID = "a4nOgmxGWg6gULfcBbAa00gXyfcwPnAFldF8RdsNyk8M";
const exToken = (aud: string) => `eyJhbGciOiJSUzI1NiJ9.${aud}…`;
const EXPIRES = T0 + 6 * 3_600_000;

const exFrame = (t: number) => ({
	url: `https://image.mux.com/${EX_PLAYBACK_ID}/thumbnail.jpg?token=${exToken("t")}`,
	timeSeconds: t,
	expiresAt: EXPIRES,
});

const EX_CUES = [
	{ start: 0.5, end: 2.0, text: "Hello and welcome" },
	{ start: 2.0, end: 4.25, text: "to the launch film." },
];

// ---------------------------------------------------------------------------

export const FILE_OPERATIONS = [
	{
		id: "files.list",
		method: "GET",
		path: "/videos/:videoId/files",
		scope: "videos:read",
		access: "path",
		summary: "List a video's original and review-copy files",
		description:
			"Both files of a video, always two entries: source (the original) and proxy (the review copy), each with status (missing, uploading, ready or failed), how the bytes arrived (method), size in bytes, probed pixel size, checksum and, while uploading, progress (uploadedBytes, uploadedFraction) and the uploadId. The same objects are on GET /videos/:videoId as source and proxy; poll this to follow an upload or import. No paging: nextCursor is always null.",
		params: videoParams,
		status: 200,
		response: lazySchema(() => listOf(videoFileSchema)),
		events: [],
		examples: [
			{
				params: { videoId: EX_VIDEO.id },
				response: { status: 200, body: { data: [exFile("source"), exFile("proxy")], nextCursor: null } },
			},
			{
				title: "An upload in progress",
				params: { videoId: EX_NEW_VIDEO.id },
				response: {
					status: 200,
					body: { data: [uploadingSource, exFile("proxy", false)], nextCursor: null },
				},
			},
		],
	},
	{
		id: "files.lookup",
		method: "GET",
		path: "/files",
		scope: "videos:read",
		access: "filtered",
		summary: "Find files by SHA-256, team-wide",
		description: `Which videos already hold a file with these bytes: give up to ${MAX_SHA256_LOOKUP} hex SHA-256s and get every file you can see whose sha256 is one of them, with its video, folder, role and status. Use it before uploading (card offload, sync tools) to skip files Kinema already has; only status ready means the bytes are stored. A hash that matches nothing is simply absent; the same bytes in several videos match once per file. A file's sha256 is the one its uploader sent: storage verifies it for single-request uploads and imports, a multipart upload's is recorded as given, and a file whose re-hash (POST /videos/:videoId/files/:role/verify) found other bytes is left out. For one video's files use GET /videos/:videoId/files. Sorted by sha256, then video id and role; paged like every list. A folder- or kind-limited key only sees files of videos inside its limits.`,
		query: lookupQuery,
		status: 200,
		response: lazySchema(() => listOf(fileMatchSchema)),
		events: [],
		errors: ["invalid_query", "invalid_cursor"],
		examples: [
			{
				title: "Which of these clips are already uploaded",
				query: { sha256: `${EX_SHA_A},${EX_SHA_B}`, role: "source" },
				response: {
					status: 200,
					body: {
						data: [
							{
								sha256: EX_SHA_A,
								videoId: EX_RAW.id,
								folderId: EX_RAW.folderId,
								role: "source",
								status: "ready",
							},
						],
						nextCursor: null,
					},
				},
			},
			{
				title: "Nothing with these bytes yet",
				query: { sha256: EX_SHA_B },
				response: { status: 200, body: { data: [], nextCursor: null } },
			},
		],
	},
	{
		id: "uploads.start",
		method: "POST",
		path: "/videos/:videoId/files/:role/uploads",
		scope: "uploads:write",
		access: "path",
		minRole: "member",
		summary: "Start a multipart upload of the original or the review copy",
		description: `Multipart is for large files (any size up to 250 GiB) and for uploads that must survive a dropped connection. The three ways in: PUT /videos/:videoId/files/:role sends a file of up to ${MAX_PUT_UPLOAD_BYTES / MB} MB in one request; POST /videos/:videoId/files/:role/import fetches a file you have a URL for; this starts a multipart upload. The response says how to split the file: partCount parts of partSizeBytes each, the last one shorter. partSizeBytes defaults to ${PART_SIZE_BYTES / MB} MiB; send your own (${MIN_PART_SIZE_BYTES / MB} MiB to ${MAX_PART_SIZE_BYTES / 1024 ** 3} GiB, at most ${MAX_UPLOAD_PARTS} parts) to upload a smaller file as several parts in parallel (e.g. 8 MiB parts on 8 connections; one connection rarely fills a link). Next: POST /uploads/:uploadId/parts for presigned URLs, PUT each part's bytes to its URL (keep each response's ETag header), then POST /uploads/:uploadId/complete. Starting again replaces any upload or import still in flight for this file; a file that is already ready is 409 file_exists (create a new version instead). A failed video goes back to uploading.`,
		params: fileParams,
		body: startUploadBody,
		status: 201,
		response: lazySchema(() => z.object({ upload: uploadSchema })),
		events: [],
		errors: ["file_exists", "too_many_parts", "storage_error"],
		examples: [
			{
				params: { videoId: EX_NEW_VIDEO.id, role: "source" },
				body: { filename: "interview_a.mov", contentType: "video/quicktime", sizeBytes: EX_SIZE },
				response: { status: 201, body: { upload: exUpload } },
			},
			{
				title: "A review copy in 8 MiB parts, to send them in parallel",
				params: { videoId: EX_NEW_VIDEO.id, role: "proxy" },
				body: {
					filename: "interview_a_review.mp4",
					contentType: "video/mp4",
					sizeBytes: 41_943_040,
					partSizeBytes: 8 * MB,
				},
				response: {
					status: 201,
					body: {
						upload: {
							...exUpload,
							role: "proxy",
							key: `raw/${EX_NEW_VIDEO.id}/proxy/interview_a_review.mp4`,
							sizeBytes: 41_943_040,
							partSizeBytes: 8 * MB,
							partCount: 5,
						},
					},
				},
			},
			{
				title: "The file is already uploaded",
				params: { videoId: EX_VIDEO.id, role: "source" },
				body: { filename: "launch_v3.mov", contentType: "video/quicktime", sizeBytes: 1000 },
				response: { status: 409, body: exError("file_exists", "This video already has a source file.") },
			},
		],
	},
	{
		id: "uploads.list_parts",
		method: "GET",
		path: "/uploads/:uploadId/parts",
		scope: "videos:read",
		access: "path",
		summary: "List the parts of a multipart upload that storage already holds",
		description:
			"For resuming: the parts storage has received so far, with their ETags and sizes in bytes. Upload only the missing ones (sign them with POST /uploads/:uploadId/parts), then complete with every part. Reading also refreshes the upload's progress. 404 once the upload has completed or been aborted; 409 not_uploading for an import's uploadId. No paging: nextCursor is always null.",
		params: uploadParams,
		status: 200,
		response: lazySchema(() => listOf(uploadPartSchema)),
		events: [],
		errors: ["not_uploading", "storage_error"],
		examples: [
			{
				params: { uploadId: EX_UPLOAD_ID },
				response: {
					status: 200,
					body: {
						data: [
							{ partNumber: 1, etag: '"a1b2c3d4e5f60718293a4b5c6d7e8f90"', sizeBytes: PART_SIZE_BYTES },
							{ partNumber: 2, etag: '"0f9e8d7c6b5a49382716f5e4d3c2b1a0"', sizeBytes: PART_SIZE_BYTES },
						],
						nextCursor: null,
					},
				},
			},
		],
	},
	{
		id: "uploads.sign_parts",
		method: "POST",
		path: "/uploads/:uploadId/parts",
		scope: "uploads:write",
		access: "path",
		minRole: "member",
		summary: "Get presigned URLs to PUT upload parts straight to storage",
		description:
			"Presigned PUT URLs, valid for an hour, for up to 100 part numbers per call (1 to partCount). PUT exactly partSizeBytes bytes to each (the last part is the remainder) and keep the ETag response header; completing needs it. Sign in batches as you go: each call also keeps the upload from being reclaimed as stale (uploads with no activity for 24 hours are failed).",
		params: uploadParams,
		body: signPartsBody,
		status: 200,
		response: lazySchema(() => z.object({ parts: z.array(signedPartSchema) })),
		events: [],
		errors: ["invalid_parts", "not_uploading", "storage_error"],
		examples: [
			{
				params: { uploadId: EX_UPLOAD_ID },
				body: { partNumbers: [1, 2] },
				response: {
					status: 200,
					body: {
						parts: [
							{ partNumber: 1, url: signedUrl(1) },
							{ partNumber: 2, url: signedUrl(2) },
						],
					},
				},
			},
		],
	},
	{
		id: "uploads.complete",
		method: "POST",
		path: "/uploads/:uploadId/complete",
		scope: "uploads:write",
		access: "path",
		minRole: "member",
		summary: "Finish a multipart upload and start processing",
		description:
			"Send every part once with the ETag its PUT returned, and optionally the whole file's hex SHA-256 (stored as given, not verified). Storage is checked first: every part present, matching its ETag and exactly the planned size; anything off is a 400 naming the part, and the upload stays open so you can re-upload that part and complete again. On success the file is ready and processing starts (Mux encodes the review copy if it is ready, else the original); wait for video.ready or poll GET /videos/:videoId. Emits video.upload.completed with data.role and data.method.",
		params: uploadParams,
		body: completeUploadBody,
		status: 200,
		response: lazySchema(() => z.object({ video: videoSchema })),
		events: ["video.upload.completed", "video.processing"],
		errors: ["incomplete_upload", "etag_mismatch", "part_size_mismatch", "not_uploading", "storage_error"],
		examples: [
			{
				params: { uploadId: EX_UPLOAD_ID },
				body: {
					parts: [
						{ partNumber: 1, etag: '"a1b2c3d4e5f60718293a4b5c6d7e8f90"' },
						{ partNumber: 2, etag: '"0f9e8d7c6b5a49382716f5e4d3c2b1a0"' },
						{ partNumber: 3, etag: '"1a2b3c4d5e6f708192a3b4c5d6e7f809"' },
						{ partNumber: 4, etag: '"9f8e7d6c5b4a39281706f5e4d3c2b1a0"' },
					],
				},
				response: { status: 200, body: { video: EX_PROCESSING } },
			},
			{
				title: "Parts are missing",
				params: { uploadId: EX_UPLOAD_ID },
				body: { parts: [{ partNumber: 1, etag: '"a1b2c3d4e5f60718293a4b5c6d7e8f90"' }] },
				response: { status: 400, body: exError("incomplete_upload", "Expected 4 distinct parts, got 1.") },
			},
		],
	},
	{
		id: "uploads.abort",
		method: "DELETE",
		path: "/uploads/:uploadId",
		scope: "uploads:write",
		access: "path",
		minRole: "member",
		summary: "Cancel an upload or import in flight",
		description:
			"Cancels the multipart upload (storage discards its parts) or, given an import's uploadId, the import. The file goes back to missing; a video with no other file uploading or ready becomes failed (video.failed), and starting a new upload revives it. 404 once the upload has completed or was already cancelled.",
		params: uploadParams,
		status: 200,
		response: lazySchema(() => z.object({ video: videoSchema })),
		events: ["video.failed"],
		examples: [
			{
				params: { uploadId: EX_UPLOAD_ID },
				response: {
					status: 200,
					body: {
						video: {
							...EX_NEW_VIDEO,
							status: "failed",
							errorMessage: "Upload cancelled.",
							updatedAt: T0 + 60_000,
							etag: String(T0 + 60_000),
						},
					},
				},
			},
		],
	},
	{
		id: "files.put",
		method: "PUT",
		path: "/videos/:videoId/files/:role",
		scope: "uploads:write",
		access: "path",
		minRole: "member",
		summary: `Upload a file of up to ${MAX_PUT_UPLOAD_BYTES / MB} MB in one request`,
		description: `The simplest upload when you have the bytes and the file is at most ${MAX_PUT_UPLOAD_BYTES / MB} MB (${MAX_PUT_UPLOAD_BYTES} bytes): the request body is the file itself, Content-Type is its type (e.g. video/mp4) and Content-Length is required (411 length_required without it, 413 payload_too_large over the limit). Larger files, or uploads that must resume, use the multipart upload (POST /videos/:videoId/files/:role/uploads); a file at a URL uses POST /videos/:videoId/files/:role/import. Pass sha256 to have storage verify the bytes (400 invalid_body on a mismatch; nothing is stored). Replaces an upload or import still in flight; 409 file_exists if the file is already ready. On success the file is ready and processing starts, as after completing a multipart upload. Not an MCP tool: send the bytes over HTTP.`,
		params: fileParams,
		query: putQuery,
		rawBody: {
			contentType: "video/*",
			description: `The file's bytes, at most ${MAX_PUT_UPLOAD_BYTES} bytes, with Content-Length set.`,
		},
		status: 200,
		response: lazySchema(() => z.object({ video: videoSchema })),
		events: ["video.upload.completed", "video.processing"],
		idempotent: false,
		mcp: false,
		errors: ["length_required", "payload_too_large", "invalid_body", "file_exists", "storage_error"],
		examples: [
			{
				params: { videoId: EX_NEW_VIDEO.id, role: "source" },
				query: { filename: "interview_a.mov" },
				headers: { "Content-Type": "video/quicktime", "Content-Length": "52428800" },
				response: {
					status: 200,
					body: { video: { ...EX_PROCESSING, source: readySource("put", 52_428_800) } },
				},
			},
			{
				title: "Too large for one request",
				params: { videoId: EX_NEW_VIDEO.id, role: "source" },
				headers: { "Content-Type": "video/quicktime", "Content-Length": "2147483648" },
				response: {
					status: 413,
					body: exError(
						"payload_too_large",
						`The file is 2147483648 bytes; PUT takes at most ${MAX_PUT_UPLOAD_BYTES}.`,
					),
				},
			},
		],
	},
	{
		id: "files.import",
		method: "POST",
		path: "/videos/:videoId/files/:role/import",
		scope: "uploads:write",
		access: "path",
		minRole: "member",
		summary: "Import a file from a URL, server-side",
		description: `For agents that have a URL rather than bytes: Kinema downloads the file itself and streams it to storage. The URL must be public https (no private, loopback or link-local hosts, no credentials); redirects are followed up to ${MAX_IMPORT_REDIRECTS} times and every hop is checked the same way. Signed URLs work: only the origin and path are kept (importUrl), never the query string. Answers 202 at once with the file uploading (method import); poll GET /videos/:videoId/files for uploadedBytes and uploadedFraction, or wait for video.upload.completed and then video.ready. The import fails (file status failed, with error) when the URL answers 4xx, serves more than ${MAX_FILE_SIZE_BYTES / 1024 ** 3} GiB, doesn't match sizeBytes or sha256 when given, or takes longer than about 13 minutes (use a multipart upload for files that large); 5xx and network errors are retried a few times with backoff. DELETE /uploads/:uploadId with the file's uploadId cancels it; starting any other upload replaces it.`,
		params: fileParams,
		body: importFileBody,
		status: 202,
		response: lazySchema(() => z.object({ video: videoSchema })),
		events: ["video.upload.completed"],
		errors: ["invalid_url", "file_exists"],
		examples: [
			{
				params: { videoId: EX_NEW_VIDEO.id, role: "source" },
				body: {
					url: "https://media.example.com/shoots/interview_a.mov?X-Amz-Signature=abc",
					sizeBytes: 2_147_483_648,
				},
				response: { status: 202, body: { video: EX_IMPORTING } },
			},
			{
				title: "A private address",
				params: { videoId: EX_NEW_VIDEO.id, role: "source" },
				body: { url: "https://10.0.0.5/file.mov" },
				response: {
					status: 400,
					body: exError(
						"invalid_url",
						"Import URLs can't point at private, loopback or link-local addresses.",
					),
				},
			},
		],
	},
	{
		id: "files.download",
		method: "GET",
		path: "/videos/:videoId/files/:role/download",
		scope: "media:download",
		access: "path",
		summary: "Get a signed download URL for the original or the review copy",
		description:
			"A presigned storage URL for the whole file, valid for an hour (expiresAt), that downloads it under its original filename. Originals can be very large (sizeBytes on GET /videos/:videoId/files); to look at a video, frames, the storyboard, the transcript or a playback session are far cheaper. 409 not_ready while that file isn't uploaded.",
		params: fileParams,
		query: lazySchema(() =>
			z.object({
				inline: z
					.literal("1")
					.optional()
					.describe("Use inline=1 to display a JPEG, PNG or WebP original in the browser."),
			}),
		),
		status: 200,
		response: downloadSchema,
		events: [],
		errors: ["not_ready"],
		examples: [
			{
				params: { videoId: EX_VIDEO.id, role: "source" },
				response: {
					status: 200,
					body: {
						url: `https://acct.r2.cloudflarestorage.com/kinema/cuts/${EX_VIDEO.id}/source/launch_v3.mov?X-Amz-Expires=3600&X-Amz-Signature=…`,
						filename: "launch_v3.mov",
						expiresAt: T0 + 3_600_000,
					},
				},
			},
			{
				title: "Nothing uploaded yet",
				params: { videoId: EX_NEW_VIDEO.id, role: "proxy" },
				response: { status: 409, body: exError("not_ready", "The proxy file isn't uploaded yet.") },
			},
		],
	},
	{
		id: "media.playback",
		method: "GET",
		path: "/videos/:videoId/playback",
		scope: "media:read",
		access: "path",
		summary: "Get signed Mux tokens to stream the video",
		description:
			"Everything a player needs: the Mux playback id and signed tokens for HLS (https://stream.mux.com/{playbackId}.m3u8?token={playbackToken}), thumbnails and the storyboard, valid for 6 hours (expiresAt). For a model looking at the video, GET /videos/:videoId/frames and /storyboard return ready-made image URLs instead. 2160p is clamped to 1080p for 1080p-tier videos. 409 not_ready until the video is ready.",
		params: videoParams,
		query: playbackQuery,
		status: 200,
		response: playbackSessionSchema,
		events: [],
		errors: ["not_ready", "playback_unavailable"],
		examples: [
			{
				params: { videoId: EX_VIDEO.id },
				query: { maxResolution: "2160p" },
				response: {
					status: 200,
					body: {
						playbackId: EX_PLAYBACK_ID,
						playbackToken: exToken("v"),
						thumbnailToken: exToken("t"),
						storyboardToken: exToken("s"),
						maxResolution: "2160p",
						expiresAt: EXPIRES,
					},
				},
			},
		],
	},
	{
		id: "media.frames",
		method: "GET",
		path: "/videos/:videoId/frames",
		scope: "media:read",
		access: "path",
		summary: "Get signed image URLs of frames at given times or evenly spaced",
		description: `JPEG stills a model can look at, as signed URLs valid for 6 hours. Pass t (seconds; one or a comma list, up to ${MAX_FRAME_COUNT}) for exact moments, such as the times of comments or transcript cues, or count for an even sweep of the whole video (default ${DEFAULT_FRAME_COUNT}). Times are clamped to the duration and echoed as timeSeconds. For a dense overview in one image use GET /videos/:videoId/storyboard; to watch, GET /videos/:videoId/playback. 409 not_ready until the video is ready (count also needs its duration).`,
		params: videoParams,
		query: framesQuery,
		status: 200,
		response: framesSchema,
		events: [],
		errors: ["not_ready", "playback_unavailable"],
		examples: [
			{
				title: "Frames at given times",
				params: { videoId: EX_VIDEO.id },
				query: { t: "12.5,41.2", width: 640 },
				response: { status: 200, body: { frames: [exFrame(12.5), exFrame(41.2)] } },
			},
			{
				title: "Evenly spaced frames",
				params: { videoId: EX_VIDEO.id },
				query: { count: 3 },
				response: { status: 200, body: { frames: [exFrame(15.4), exFrame(46.2), exFrame(77)] } },
			},
		],
	},
	{
		id: "media.storyboard",
		method: "GET",
		path: "/videos/:videoId/storyboard",
		scope: "media:read",
		access: "path",
		summary: "Get the signed storyboard image and its VTT tile map",
		description:
			"One sprite image of thumbnails across the whole video, plus a WebVTT file mapping time ranges to tiles (#xywh=x,y,w,h), both signed for 6 hours. The cheapest way to see a whole video at once; use GET /videos/:videoId/frames for full-size stills at chosen times. 409 not_ready until the video is ready.",
		params: videoParams,
		status: 200,
		response: storyboardSchema,
		events: [],
		errors: ["not_ready", "playback_unavailable"],
		examples: [
			{
				params: { videoId: EX_VIDEO.id },
				response: {
					status: 200,
					body: {
						imageUrl: `https://image.mux.com/${EX_PLAYBACK_ID}/storyboard.jpg?token=${exToken("s")}`,
						vttUrl: `https://image.mux.com/${EX_PLAYBACK_ID}/storyboard.vtt?token=${exToken("s")}`,
						expiresAt: EXPIRES,
					},
				},
			},
		],
	},
	{
		id: "media.transcript",
		method: "GET",
		path: "/videos/:videoId/transcript",
		scope: "media:read",
		access: "path",
		summary: "Get the spoken-word transcript with timestamps",
		description:
			"What is said in the video, from saved corrections or Mux's auto-generated English captions: cues with start and end in seconds, plus the whole text. status is ready, preparing (captions are still generating; retry after Retry-After seconds) or unavailable (no audio, or generation failed). from/to (seconds) keep only the cues overlapping that span. format=vtt or srt returns a subtitle file and text one paragraph, once ready. To find a phrase across many videos use GET /search with types=transcripts instead of fetching every transcript. 409 not_ready until the video is ready.",
		params: videoParams,
		query: transcriptQuery,
		status: 200,
		response: transcriptSchema,
		alsoReturns: ["text/vtt", "application/x-subrip", "text/plain"],
		events: [],
		errors: ["not_ready", "mux_error"],
		examples: [
			{
				params: { videoId: EX_VIDEO.id },
				response: {
					status: 200,
					body: {
						status: "ready",
						language: "en",
						cues: EX_CUES,
						text: "Hello and welcome to the launch film.",
					},
				},
			},
			{
				title: "Still generating",
				params: { videoId: EX_VIDEO.id },
				query: { format: "srt" },
				response: { status: 200, body: { status: "preparing", language: "en", cues: [], text: "" } },
			},
		],
	},
	{
		id: "media.reprocess",
		method: "POST",
		path: "/videos/:videoId/reprocess",
		scope: "media:process",
		access: "path",
		minRole: "member",
		summary: "Re-encode the video, for example at 4K",
		description:
			"Builds a new Mux encode from the original (else the review copy) at resolutionTier. A playing video keeps playing: the new encode is swapped in when it's ready (pendingResolutionTier until then; video.reprocess.completed when done). A video that never became playable is re-encoded in place, which is also how to retry a failed one. 2160p costs more and is refused (409 source_not_4k) when the file is 1080 lines or fewer. Emits video.processing, or video.failed if the encode couldn't start.",
		params: videoParams,
		body: reprocessBody,
		status: 200,
		response: lazySchema(() => z.object({ video: videoSchema })),
		events: ["video.processing", "video.failed"],
		errors: ["source_not_4k", "not_ready", "conflict", "mux_error"],
		examples: [
			{
				params: { videoId: EX_VIDEO.id },
				body: { resolutionTier: "2160p" },
				response: {
					status: 200,
					body: {
						video: {
							...EX_VIDEO,
							resolutionTier: "1080p",
							pendingResolutionTier: "2160p",
							updatedAt: T0,
							etag: String(T0),
						},
					},
				},
			},
			{
				title: "The original isn't 4K",
				params: { videoId: EX_VIDEO.id },
				body: { resolutionTier: "2160p" },
				response: {
					status: 409,
					body: exError("source_not_4k", "The original is 1920x1080, so 4K wouldn't look any sharper."),
				},
			},
		],
	},
] as const satisfies readonly Operation[];
