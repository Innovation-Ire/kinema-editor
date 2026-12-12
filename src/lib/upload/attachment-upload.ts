// A comment attachment from the browser straight to R2: start it on the video
// (POST /videos/:id/attachments), PUT the bytes (one request, or each part of
// a large clip), then complete. The comment links it when it's posted.
import { api } from "#/lib/api.ts";
import { probeVideoSize, putPart } from "#/lib/upload/browser-upload.ts";
import {
	ATTACHMENT_CONTENT_TYPES,
	type AttachmentKind,
	type CommentAttachment,
	MAX_ATTACHMENT_BYTES,
} from "#shared/contract.ts";
import type { Attachment, AttachmentUpload } from "#shared/operations/attachments.ts";

const BY_EXTENSION: Record<string, string> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	webp: "image/webp",
	gif: "image/gif",
	avif: "image/avif",
	heic: "image/heic",
	heif: "image/heif",
	pdf: "application/pdf",
	mp4: "video/mp4",
	m4v: "video/x-m4v",
	mov: "video/quicktime",
	webm: "video/webm",
};

/** The file's content type as the API knows it (browsers leave HEIC and some MOVs blank). */
export function attachmentContentType(file: File): string | null {
	const declared = file.type.toLowerCase();
	if (ATTACHMENT_CONTENT_TYPES[declared]) return declared;
	const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
	return BY_EXTENSION[ext] ?? null;
}

/** Why the file can't be attached, or null if it can. */
export function attachmentProblem(file: File): string | null {
	const type = attachmentContentType(file);
	const kind = type ? ATTACHMENT_CONTENT_TYPES[type] : undefined;
	if (!kind) return `${file.name} isn’t an image, PDF or video clip`;
	const max = MAX_ATTACHMENT_BYTES[kind];
	if (file.size > max) return `${file.name} is over ${Math.round(max / 1024 ** 2)} MB`;
	if (file.size === 0) return `${file.name} is empty`;
	return null;
}

export function attachmentKindOf(file: File): AttachmentKind {
	const type = attachmentContentType(file);
	return (type && ATTACHMENT_CONTENT_TYPES[type]) || "image";
}

async function pixelSize(file: File, kind: AttachmentKind) {
	if (kind === "video") return await probeVideoSize(file);
	if (kind !== "image") return null;
	try {
		const bitmap = await createImageBitmap(file);
		const size = { width: bitmap.width, height: bitmap.height };
		bitmap.close();
		return size;
	} catch {
		return null; // HEIC and friends: the browser can't decode them; upload without a size.
	}
}

export function toCommentAttachment(attachment: Attachment): CommentAttachment {
	const { id, kind, filename, contentType, sizeBytes, width, height, durationSeconds } = attachment;
	return { id, kind, filename, contentType, sizeBytes, width, height, durationSeconds };
}

/**
 * Uploads `file` as an attachment on `videoId` and returns it ready to post.
 * `onProgress` gets 0..1. Aborting cancels the PUTs and deletes the attachment.
 */
export async function uploadAttachment(
	videoId: string,
	file: File,
	{ onProgress, signal }: { onProgress?: (fraction: number) => void; signal: AbortSignal },
): Promise<Attachment> {
	const contentType = attachmentContentType(file);
	if (!contentType) throw new Error(attachmentProblem(file) ?? "Unsupported file");
	const kind = ATTACHMENT_CONTENT_TYPES[contentType] ?? "image";
	const size = await pixelSize(file, kind);
	const started = await api<{ attachment: Attachment; upload: AttachmentUpload }>(
		`/api/videos/${encodeURIComponent(videoId)}/attachments`,
		{
			body: {
				filename: file.name,
				contentType,
				sizeBytes: file.size,
				...(size ? { width: size.width, height: size.height } : {}),
			},
			signal,
		},
	);
	const { attachment, upload } = started;
	const path = `/api/attachments/${encodeURIComponent(attachment.id)}`;
	try {
		let parts: { partNumber: number; etag: string }[] | undefined;
		if (upload.method === "put" && upload.url) {
			// A typeless slice: no Content-Type goes out, which the presigned URL doesn't cover.
			await putPart(upload.url, file.slice(), signal, (loaded) => onProgress?.(loaded / file.size));
		} else {
			parts = [];
			let done = 0;
			for (const part of upload.parts) {
				const start = (part.partNumber - 1) * upload.partSizeBytes;
				const blob = file.slice(start, Math.min(file.size, start + upload.partSizeBytes));
				const etag = await putPart(part.url, blob, signal, (loaded) =>
					onProgress?.((done + loaded) / file.size),
				);
				done += blob.size;
				parts.push({ partNumber: part.partNumber, etag });
			}
		}
		onProgress?.(1);
		const completed = await api<{ attachment: Attachment }>(`${path}/complete`, {
			body: parts ? { parts } : {},
			signal,
		});
		return completed.attachment;
	} catch (error) {
		// Don't leave a half-uploaded file behind (the hourly sweep would, after a day).
		void api(path, { method: "DELETE" }).catch(() => undefined);
		throw error;
	}
}
