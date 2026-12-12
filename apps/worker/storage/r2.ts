// R2 access for uploads and downloads. Owned by the uploads workstream; the
// signatures are fixed so other modules can call them.
//
// Multipart uploads go browser/CLI -> R2 directly with presigned UploadPart
// URLs (Workers cap request bodies at 100 MB). Create/complete/abort/list use
// R2's S3 API with the same credentials so the uploadId is shared. PUT
// uploads and URL imports write through the BUCKET binding (putObject, and
// the binding's own multipart API in apps/worker/api/imports.ts).
//
// Adapted from pingdotgg/lawn (MIT): convex/s3Multipart.ts, ported from the
// AWS SDK to aws4fetch (SigV4) with path-style URLs.
import { AwsClient } from "aws4fetch";

export type StartedMultipart = { key: string; uploadId: string };

/** Thrown for a non-2xx (or a 200 with an <Error> body) from the R2 S3 API. */
export class R2Error extends Error {
	constructor(
		readonly status: number,
		readonly code: string,
		message: string,
	) {
		super(message);
		this.name = "R2Error";
	}
}

const clients = new WeakMap<object, AwsClient>();

function client(env: Env): AwsClient {
	let aws = clients.get(env);
	if (!aws) {
		aws = new AwsClient({
			accessKeyId: env.R2_ACCESS_KEY_ID,
			secretAccessKey: env.R2_SECRET_ACCESS_KEY,
			service: "s3",
			region: "auto",
			// aws4fetch retries 5xx/429 with backoff; keep it short inside a request.
			retries: 2,
		});
		clients.set(env, aws);
	}
	return aws;
}

/** Path-style object URL: `<R2_ENDPOINT>/<bucket>/<key>`, each key segment encoded. */
export function objectUrl(env: Env, key: string, query?: Record<string, string>): URL {
	const endpoint = env.R2_ENDPOINT.replace(/\/+$/, "");
	const path = key.split("/").map(encodeURIComponent).join("/");
	const url = new URL(`${endpoint}/${encodeURIComponent(env.R2_BUCKET_NAME)}/${path}`);
	for (const [name, value] of Object.entries(query ?? {})) url.searchParams.set(name, value);
	return url;
}

async function send(env: Env, url: URL, init: RequestInit): Promise<string> {
	const res = await client(env).fetch(url.toString(), init);
	const text = await res.text();
	// CompleteMultipartUpload can answer 200 with an <Error> body.
	if (!res.ok || /^\s*(<\?xml[^>]*>\s*)?<Error>/.test(text)) {
		const code = xmlText(text, "Code") ?? `http_${res.status}`;
		const message = xmlText(text, "Message") ?? `R2 request failed with HTTP ${res.status}.`;
		throw new R2Error(res.ok ? 500 : res.status, code, message);
	}
	return text;
}

// ---------------------------------------------------------------------------
// Minimal XML helpers. The S3 responses we read are flat and well-formed;
// these extract element text without a parser dependency.

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

export function decodeXml(value: string): string {
	return value.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (_, entity: string) => {
		if (entity.startsWith("#x")) return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
		if (entity.startsWith("#")) return String.fromCodePoint(Number.parseInt(entity.slice(1), 10));
		return ENTITIES[entity] ?? "";
	});
}

export function escapeXml(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Text of the first `<tag>…</tag>` in `xml`, entity-decoded; null when absent. */
export function xmlText(xml: string, tag: string): string | null {
	const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(xml);
	return match?.[1] === undefined ? null : decodeXml(match[1].trim());
}

/** Inner XML of every `<tag>…</tag>` block in `xml`. */
export function xmlBlocks(xml: string, tag: string): string[] {
	const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "g");
	return Array.from(xml.matchAll(re), (m) => m[1] ?? "");
}

export function parseInitiateMultipartUpload(xml: string): string {
	const uploadId = xmlText(xml, "UploadId");
	if (!uploadId) throw new R2Error(500, "missing_upload_id", "R2 did not return an UploadId.");
	return uploadId;
}

export type ListPartsPage = {
	parts: { partNumber: number; etag: string; sizeBytes: number }[];
	isTruncated: boolean;
	nextPartNumberMarker: string | null;
};

export function parseListParts(xml: string): ListPartsPage {
	const parts: ListPartsPage["parts"] = [];
	for (const block of xmlBlocks(xml, "Part")) {
		const partNumber = Number(xmlText(block, "PartNumber"));
		const etag = xmlText(block, "ETag");
		const sizeBytes = Number(xmlText(block, "Size"));
		if (Number.isInteger(partNumber) && partNumber > 0 && etag && Number.isFinite(sizeBytes)) {
			parts.push({ partNumber, etag, sizeBytes });
		}
	}
	return {
		parts,
		isTruncated: xmlText(xml, "IsTruncated") === "true",
		nextPartNumberMarker: xmlText(xml, "NextPartNumberMarker") || null,
	};
}

/** S3 wants ETags exactly as UploadPart returned them: quoted. */
export function quoteEtag(etag: string): string {
	return `"${etag.trim().replaceAll('"', "")}"`;
}

export function buildCompleteMultipartXml(parts: { partNumber: number; etag: string }[]): string {
	const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
	const body = sorted
		.map(
			(p) =>
				`<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${escapeXml(quoteEtag(p.etag))}</ETag></Part>`,
		)
		.join("");
	return `<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${body}</CompleteMultipartUpload>`;
}

/** RFC 6266 attachment header with an ASCII fallback and a UTF-8 filename*. */
export function attachmentDisposition(filename: string): string {
	const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
	return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

async function presign(env: Env, method: string, url: URL, expiresInSeconds: number): Promise<string> {
	url.searchParams.set("X-Amz-Expires", String(Math.max(1, Math.min(604_800, Math.floor(expiresInSeconds)))));
	const signed = await client(env).sign(url.toString(), { method, aws: { signQuery: true } });
	return signed.url;
}

// ---------------------------------------------------------------------------

export async function startMultipart(env: Env, key: string, contentType: string): Promise<StartedMultipart> {
	const xml = await send(env, objectUrl(env, key, { uploads: "" }), {
		method: "POST",
		headers: { "Content-Type": contentType },
	});
	return { key, uploadId: parseInitiateMultipartUpload(xml) };
}

/** Presigned PUT URLs for UploadPart, valid for `expiresInSeconds`. */
export async function signUploadParts(
	env: Env,
	key: string,
	uploadId: string,
	partNumbers: number[],
	expiresInSeconds = 3600,
): Promise<{ partNumber: number; url: string }[]> {
	return await Promise.all(
		partNumbers.map(async (partNumber) => ({
			partNumber,
			url: await presign(
				env,
				"PUT",
				objectUrl(env, key, { partNumber: String(partNumber), uploadId }),
				expiresInSeconds,
			),
		})),
	);
}

export async function listUploadedParts(
	env: Env,
	key: string,
	uploadId: string,
): Promise<{ partNumber: number; etag: string; sizeBytes: number }[]> {
	const parts: ListPartsPage["parts"] = [];
	let marker: string | null = null;
	// 10,000 parts max at 1,000 per page; the bound guards against a marker loop.
	for (let page = 0; page < 20; page++) {
		const query: Record<string, string> = { uploadId, "max-parts": "1000" };
		if (marker) query["part-number-marker"] = marker;
		const result = parseListParts(await send(env, objectUrl(env, key, query), { method: "GET" }));
		parts.push(...result.parts);
		if (!result.isTruncated || !result.nextPartNumberMarker || result.nextPartNumberMarker === marker) break;
		marker = result.nextPartNumberMarker;
	}
	return parts.sort((a, b) => a.partNumber - b.partNumber);
}

export async function completeMultipart(
	env: Env,
	key: string,
	uploadId: string,
	parts: { partNumber: number; etag: string }[],
): Promise<void> {
	await send(env, objectUrl(env, key, { uploadId }), {
		method: "POST",
		headers: { "Content-Type": "application/xml" },
		body: buildCompleteMultipartXml(parts),
	});
}

/** Idempotent: an upload that is already gone counts as aborted. */
export async function abortMultipart(env: Env, key: string, uploadId: string): Promise<void> {
	try {
		await send(env, objectUrl(env, key, { uploadId }), { method: "DELETE" });
	} catch (error) {
		if (error instanceof R2Error && (error.status === 404 || error.code === "NoSuchUpload")) return;
		throw error;
	}
}

/** Presigned GET, used for downloads and for Mux to fetch the input. */
export async function presignGet(
	env: Env,
	key: string,
	options: { expiresInSeconds: number; downloadFilename?: string; responseContentType?: string },
): Promise<string> {
	const query: Record<string, string> = {};
	if (options.downloadFilename) {
		query["response-content-disposition"] = attachmentDisposition(options.downloadFilename);
	}
	// Serve with this type whatever the uploader sent (comment attachments).
	if (options.responseContentType) query["response-content-type"] = options.responseContentType;
	return await presign(env, "GET", objectUrl(env, key, query), options.expiresInSeconds);
}

export async function deleteObject(env: Env, key: string): Promise<void> {
	await env.BUCKET.delete(key);
}

// ---------------------------------------------------------------------------
// Through the S3 API, for objects that arrive over presigned URLs (comment
// attachments): the same endpoint the browser wrote to, in dev and prod.

/** Presigned PutObject URL: one request with the whole file (S3 allows up to 5 GB). */
export async function presignPut(env: Env, key: string, expiresInSeconds: number): Promise<string> {
	return await presign(env, "PUT", objectUrl(env, key), expiresInSeconds);
}

/** The object's size in bytes, or null when it doesn't exist. */
export async function headObjectSize(env: Env, key: string): Promise<number | null> {
	const res = await client(env).fetch(objectUrl(env, key).toString(), { method: "HEAD" });
	if (res.status === 404) return null;
	if (!res.ok) throw new R2Error(res.status, `http_${res.status}`, `R2 HEAD failed with HTTP ${res.status}.`);
	const length = Number(res.headers.get("content-length"));
	return Number.isFinite(length) ? length : null;
}

/** Idempotent: a missing object counts as deleted. */
export async function deleteObjectS3(env: Env, key: string): Promise<void> {
	const res = await client(env).fetch(objectUrl(env, key).toString(), { method: "DELETE" });
	if (!res.ok && res.status !== 404) {
		throw new R2Error(res.status, `http_${res.status}`, `R2 DELETE failed with HTTP ${res.status}.`);
	}
}

// ---------------------------------------------------------------------------
// Through the R2 binding: single-request PUT uploads and URL imports, where
// the Worker itself holds the bytes.

/** The bytes didn't hash to the SHA-256 the caller gave; R2 stored nothing. */
export class ChecksumMismatchError extends Error {
	constructor(message = "The SHA-256 checksum didn't match the bytes received.") {
		super(message);
		this.name = "ChecksumMismatchError";
	}
}

/** R2's BadDigest (code 10037): "The SHA-256 checksum you specified did not match what we received." */
export function isChecksumMismatch(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return /\b10037\b/.test(message) || /checksum you specified did not match/i.test(message);
}

/**
 * One-request upload through the binding. `body` must have a known length (a
 * request/response body with Content-Length, or a FixedLengthStream). With
 * `sha256` (hex), R2 verifies the bytes and stores nothing on a mismatch,
 * which throws ChecksumMismatchError.
 */
export async function putObject(
	env: Env,
	key: string,
	body: ReadableStream | ArrayBuffer | ArrayBufferView,
	options: { contentType?: string; sha256?: string } = {},
): Promise<R2Object> {
	try {
		return await env.BUCKET.put(key, body, {
			httpMetadata: options.contentType ? { contentType: options.contentType } : undefined,
			sha256: options.sha256,
		});
	} catch (error) {
		if (isChecksumMismatch(error)) throw new ChecksumMismatchError();
		throw error;
	}
}
