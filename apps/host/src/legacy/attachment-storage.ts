import { createHash, randomBytes } from "node:crypto";
import { ATTACHMENT_PART_SIZE_BYTES } from "#shared/operations/attachments.ts";
import type { Queryable } from "../db/pool.ts";
import { HostError } from "../db/repository.ts";
import type { AuthenticatedSession } from "../security/sessions.ts";
import type { PostgresObjectStore } from "./objects.ts";
import { validateSignature } from "../media/service.ts";
export class R2Error extends Error {
	code = "storage_error";
}
type StorageContext = {
	store: PostgresObjectStore;
	db: Queryable;
	session: AuthenticatedSession;
	origin: string;
};
const contexts = new WeakMap<Env, StorageContext>();
export function bindAttachmentStorage(env: Env, context: StorageContext) {
	contexts.set(env, context);
}
function context(env: Env) {
	const ctx = contexts.get(env);
	if (!ctx) throw new HostError("standalone_unsupported", "Object storage is not configured", 501);
	return ctx;
}
const digest = (token: string) => createHash("sha256").update(token).digest("hex");
async function grant(env: Env, id: string, part: number, ttl: number) {
	const { db, session, origin } = context(env);
	const token = randomBytes(32).toString("base64url");
	await db.query(
		"INSERT INTO host_legacy_upload_grants(token_hash,upload_id,session_id,part_number,expires_at) VALUES($1,$2,$3,$4,$5)",
		[digest(token), id, session.id, part, Date.now() + ttl * 1000],
	);
	return `${origin}/api/attachments/upload/${token}`;
}
export async function presignPut(env: Env, key: string, ttl: number, size: number, type: string) {
	const { store, db } = context(env);
	const id = await store.start(key, size, size, type, db);
	return grant(env, id, 1, ttl);
}
export async function startMultipart(env: Env, key: string, type: string, size: number) {
	const { store, db } = context(env);
	return { uploadId: await store.start(key, size, ATTACHMENT_PART_SIZE_BYTES, type, db) };
}
export async function signUploadParts(env: Env, _key: string, id: string, parts: number[], ttl: number) {
	return Promise.all(
		parts.map(async (partNumber) => ({ partNumber, url: await grant(env, id, partNumber, ttl) })),
	);
}
export function attachmentSignature(type: string, bytes: Buffer) {
	let valid = false;
	switch (type) {
		case "image/png":
			valid = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
			break;
		case "image/jpeg":
			valid = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
			break;
		case "image/gif":
			valid = ["GIF87a", "GIF89a"].includes(bytes.toString("ascii", 0, 6));
			break;
		case "image/webp":
			valid = bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
			break;
		case "image/avif":
			valid =
				bytes.toString("ascii", 4, 8) === "ftyp" && ["avif", "avis"].includes(bytes.toString("ascii", 8, 12));
			break;
		case "image/heif":
		case "image/heic":
			valid =
				bytes.toString("ascii", 4, 8) === "ftyp" &&
				["heic", "heix", "hevc", "hevx", "mif1"].includes(bytes.toString("ascii", 8, 12));
			break;
		case "application/pdf":
			valid = bytes.toString("ascii", 0, 5) === "%PDF-";
			break;
		default:
			try {
				validateSignature(bytes, type === "video/x-m4v" ? "video/mp4" : type);
			} catch {
				throw new HostError("invalid_signature", "File signature does not match the declared type", 400);
			}
			return;
	}
	if (!valid)
		throw new HostError("invalid_signature", "File signature does not match the declared type", 400);
}
export async function completeMultipart(
	env: Env,
	_key: string,
	id: string,
	parts: { partNumber: number; etag: string }[],
) {
	const { store, db } = context(env);
	const row = (await db.query("SELECT content_type FROM host_legacy_uploads WHERE id=$1", [id])).rows[0];
	if (!row) throw new HostError("not_found", "Upload not found", 404);
	await store.complete(id, parts, (bytes) => attachmentSignature(String(row.content_type), bytes), db);
}
export async function headObjectSize(env: Env, key: string) {
	const { store, db } = context(env);
	let object = await store.head(key, db);
	if (!object) {
		const upload = (
			await db.query(
				"SELECT * FROM host_legacy_uploads WHERE key=$1 AND state='uploading' AND size_bytes=part_size ORDER BY created_at DESC LIMIT 1",
				[key],
			)
		).rows[0];
		if (upload) {
			const parts = (
				await db.query("SELECT number,sha256 FROM host_legacy_parts WHERE upload_id=$1", [upload.id])
			).rows;
			if (parts.length) {
				await completeMultipart(
					env,
					key,
					String(upload.id),
					parts.map((p) => ({ partNumber: Number(p.number), etag: String(p.sha256) })),
				);
				object = await store.head(key, db);
			}
		}
	}
	return object ? Number(object.size_bytes) : null;
}
export async function abortMultipart(env: Env, _key: string, id: string) {
	const { store, db } = context(env);
	await store.abort(id, db);
}
export async function deleteObjectS3(env: Env, key: string) {
	const { store, db } = context(env);
	await store.delete(key, db);
}
export async function presignGet(
	env: Env,
	key: string,
	options: { expiresInSeconds: number; responseContentType?: string; downloadFilename?: string },
) {
	const { db, origin } = context(env);
	const row = (await db.query("SELECT id FROM comment_attachments WHERE key=$1", [key])).rows[0];
	if (!row) throw new HostError("not_found", "Attachment not found", 404);
	return `${origin}/api/attachments/${encodeURIComponent(String(row.id))}/content${options.downloadFilename ? "?download=1" : ""}`;
}
export async function receiveAttachment(
	store: PostgresObjectStore,
	session: AuthenticatedSession,
	request: Request,
	token: string,
	origin: string,
) {
	if (request.headers.get("origin") !== origin)
		throw new HostError("forbidden", "Upload origin does not match host", 403);
	const row = (
		await store.pool.query(
			`SELECT g.*,a.uploader_id FROM host_legacy_upload_grants g JOIN host_legacy_uploads u ON u.id=g.upload_id JOIN comment_attachments a ON a.key=u.key WHERE g.token_hash=$1 AND g.session_id=$2 AND g.expires_at>$3 AND a.status='uploading'`,
			[digest(token), session.id, Date.now()],
		)
	).rows[0];
	if (!row || row.uploader_id !== session.userId)
		throw new HostError("forbidden", "Upload grant is expired or belongs to another device", 403);
	if (!request.body) throw new HostError("invalid_body", "Upload body is required", 400);
	const etag = await store.part(
		String(row.upload_id),
		Number(row.part_number),
		request.body,
		request.headers.get("x-content-sha256") ?? undefined,
	);
	return new Response(null, { headers: { ETag: `"${etag}"`, "Cache-Control": "no-store" } });
}
