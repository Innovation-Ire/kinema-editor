// A local S3-compatible endpoint over the R2 store, for what apps/worker/storage/r2.ts
// sends to R2's S3 API: path-style `<basePath>/<bucket>/<key>`, AWS SigV4 in an
// Authorization header or a presigned query, multipart create/upload/list/
// complete/abort, and object GET/HEAD/PUT/DELETE. Bodies stream both ways.
//
// The signature check rebuilds the canonical request exactly as aws4fetch
// 1.0.20 does for service "s3": the path is decoded and re-encoded per RFC
// 3986 (`+` in the raw path read as a space), the query is deduplicated by
// name (first wins), encoded and sorted, header values have whitespace runs
// collapsed, and the payload hash is the x-amz-content-sha256 header
// (UNSIGNED-PAYLOAD for presigned URLs).
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { parseByteRange, unsatisfiableContentRange } from "../shared/byte-range.ts";
import type { R2Store } from "./r2-store.ts";
import { R2StoreError } from "./r2-types.ts";

export type S3HandlerOptions = {
	store: R2Store;
	bucket: string;
	accessKeyId: string;
	secretAccessKey: string;
	/** Mount point, e.g. "/_s3". */
	basePath: string;
	/** Origins allowed to call the endpoint from a browser (exact match, or "*"). */
	allowedOrigins: readonly string[];
};

const ALGORITHM = "AWS4-HMAC-SHA256";
const UNSIGNED = "UNSIGNED-PAYLOAD";
const REGIONS = new Set(["auto", "us-east-1"]);
const MAX_SKEW_MS = 15 * 60 * 1000;
const MAX_PRESIGN_SECONDS = 604_800;
const MAX_XML_BYTES = 4 * 1024 * 1024;
const CORS_METHODS = "GET, HEAD, PUT, POST, DELETE";
const CORS_EXPOSE =
	"ETag, Content-Range, Content-Length, Accept-Ranges, Content-Disposition, x-amz-request-id";
const XMLNS = "http://s3.amazonaws.com/doc/2006-03-01/";
const XML_DECL = '<?xml version="1.0" encoding="UTF-8"?>\n';

class S3Error extends Error {
	constructor(
		readonly status: number,
		readonly code: string,
		message: string,
		readonly headers: Record<string, string> = {},
	) {
		super(message);
		this.name = "S3Error";
	}
}

function escapeXml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeXml(value: string): string {
	return value.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (_, entity: string) => {
		if (entity.startsWith("#x")) return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
		if (entity.startsWith("#")) return String.fromCodePoint(Number.parseInt(entity.slice(1), 10));
		return ENTITIES[entity] ?? "";
	});
}

function xmlResponse(status: number, body: string, headers: Record<string, string> = {}): Response {
	return new Response(XML_DECL + body, {
		status,
		headers: { "content-type": "application/xml", ...headers },
	});
}

// ---------------------------------------------------------------------------
// SigV4, mirroring aws4fetch 1.0.20 for service "s3"

function encodeRfc3986(value: string): string {
	return value.replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function canonicalPath(pathname: string): string {
	let decoded: string;
	try {
		decoded = decodeURIComponent(pathname.replace(/\+/g, " "));
	} catch {
		decoded = pathname;
	}
	return encodeRfc3986(encodeURIComponent(decoded).replace(/%2F/g, "/"));
}

function canonicalQuery(params: URLSearchParams, omit?: string): string {
	const seen = new Set<string>();
	return [...params]
		.filter(([name]) => {
			if (!name || name === omit || seen.has(name)) return false;
			seen.add(name);
			return true;
		})
		.map((pair) => pair.map((p) => encodeRfc3986(encodeURIComponent(p))) as [string, string])
		.sort(([k1, v1], [k2, v2]) => (k1 < k2 ? -1 : k1 > k2 ? 1 : v1 < v2 ? -1 : v1 > v2 ? 1 : 0))
		.map((pair) => pair.join("="))
		.join("&");
}

function hmac(key: string | Buffer, data: string): Buffer {
	return createHmac("sha256", key).update(data).digest();
}

/** "20240101T000000Z" -> epoch ms; NaN when malformed. */
function parseAmzDate(value: string): number {
	const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(value);
	if (!m) return Number.NaN;
	return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
}

type SignatureInput = {
	credential: string;
	signedHeaders: string;
	signature: string;
	datetime: string;
	payloadHash: string;
	query: string;
};

function sameHex(a: string, b: string): boolean {
	const x = Buffer.from(a.toLowerCase());
	const y = Buffer.from(b);
	return x.length === y.length && timingSafeEqual(x, y);
}

type AuthResult = { payloadHash: string };

function authenticate(request: Request, url: URL, opts: S3HandlerOptions, now: number): AuthResult {
	const authorization = request.headers.get("authorization");
	const presigned = url.searchParams.has("X-Amz-Signature") || url.searchParams.has("X-Amz-Algorithm");
	if (authorization && presigned) {
		throw new S3Error(400, "InvalidArgument", "Only one auth mechanism allowed.");
	}
	let input: SignatureInput;
	if (presigned) {
		const q = url.searchParams;
		const algorithm = q.get("X-Amz-Algorithm");
		const credential = q.get("X-Amz-Credential");
		const datetime = q.get("X-Amz-Date");
		const expires = q.get("X-Amz-Expires");
		const signedHeaders = q.get("X-Amz-SignedHeaders");
		const signature = q.get("X-Amz-Signature");
		if (!algorithm || !credential || !datetime || !expires || !signedHeaders || !signature) {
			throw new S3Error(
				400,
				"AuthorizationQueryParametersError",
				"Query-string authentication requires the X-Amz-Algorithm, X-Amz-Credential, X-Amz-Signature, " +
					"X-Amz-Date, X-Amz-SignedHeaders, and X-Amz-Expires parameters.",
			);
		}
		if (algorithm !== ALGORITHM) {
			throw new S3Error(
				400,
				"AuthorizationQueryParametersError",
				"X-Amz-Algorithm only supports AWS4-HMAC-SHA256.",
			);
		}
		const seconds = Number(expires);
		if (!/^\d+$/.test(expires) || seconds < 1 || seconds > MAX_PRESIGN_SECONDS) {
			throw new S3Error(
				400,
				"AuthorizationQueryParametersError",
				"X-Amz-Expires must be between 1 and 604800 seconds.",
			);
		}
		const signedAt = parseAmzDate(datetime);
		if (Number.isNaN(signedAt)) {
			throw new S3Error(
				400,
				"AuthorizationQueryParametersError",
				"X-Amz-Date must be in ISO8601 basic format.",
			);
		}
		if (signedAt - now > MAX_SKEW_MS) throw new S3Error(403, "AccessDenied", "Request is not valid yet");
		if (now > signedAt + seconds * 1000) throw new S3Error(403, "AccessDenied", "Request has expired");
		const signedList = signedHeaders.split(";");
		input = {
			credential,
			signedHeaders,
			signature,
			datetime,
			payloadHash: signedList.includes("x-amz-content-sha256")
				? (request.headers.get("x-amz-content-sha256") ?? UNSIGNED)
				: UNSIGNED,
			query: canonicalQuery(url.searchParams, "X-Amz-Signature"),
		};
	} else if (authorization) {
		const match =
			/^AWS4-HMAC-SHA256\s+Credential\s*=\s*([^,\s]+)\s*,\s*SignedHeaders\s*=\s*([^,\s]+)\s*,\s*Signature\s*=\s*([0-9a-fA-F]+)\s*$/.exec(
				authorization,
			);
		if (!match) {
			throw new S3Error(400, "AuthorizationHeaderMalformed", "The authorization header is malformed.");
		}
		const datetime = request.headers.get("x-amz-date");
		if (!datetime || Number.isNaN(parseAmzDate(datetime))) {
			throw new S3Error(403, "AccessDenied", "AWS authentication requires a valid X-Amz-Date header.");
		}
		if (Math.abs(parseAmzDate(datetime) - now) > MAX_SKEW_MS) {
			throw new S3Error(
				403,
				"RequestTimeTooSkewed",
				"The difference between the request time and the current time is too large.",
			);
		}
		const payloadHash = request.headers.get("x-amz-content-sha256");
		if (!payloadHash) {
			throw new S3Error(
				400,
				"InvalidRequest",
				"Missing required header for this request: x-amz-content-sha256",
			);
		}
		input = {
			credential: match[1] as string,
			signedHeaders: match[2] as string,
			signature: match[3] as string,
			datetime,
			payloadHash,
			query: canonicalQuery(url.searchParams),
		};
	} else {
		throw new S3Error(403, "AccessDenied", "Access Denied");
	}

	const scope = input.credential.split("/");
	const [accessKeyId, date, region, service, terminator] = scope;
	if (scope.length !== 5 || terminator !== "aws4_request") {
		throw new S3Error(400, "AuthorizationHeaderMalformed", "The credential scope is malformed.");
	}
	if (accessKeyId !== opts.accessKeyId) {
		throw new S3Error(
			403,
			"InvalidAccessKeyId",
			"The AWS Access Key Id you provided does not exist in our records.",
		);
	}
	if (date !== input.datetime.slice(0, 8) || !REGIONS.has(region as string) || service !== "s3") {
		throw new S3Error(
			400,
			"AuthorizationHeaderMalformed",
			"The credential scope doesn't match this endpoint.",
		);
	}
	const signedHeaders = input.signedHeaders.split(";");
	if (!signedHeaders.includes("host")) {
		throw new S3Error(400, "AuthorizationHeaderMalformed", "The host header must be signed.");
	}

	const kDate = hmac(`AWS4${opts.secretAccessKey}`, date);
	const kSigning = hmac(hmac(hmac(kDate, region as string), "s3"), "aws4_request");
	const credentialScope = scope.slice(1).join("/");
	const signatureFor = (host: string): string => {
		const canonicalHeaders = signedHeaders
			.map(
				(name) =>
					`${name}:${name === "host" ? host : (request.headers.get(name) ?? "").replace(/\s+/g, " ")}`,
			)
			.join("\n");
		const canonicalRequest = [
			request.method.toUpperCase(),
			canonicalPath(url.pathname),
			input.query,
			`${canonicalHeaders}\n`,
			input.signedHeaders,
			input.payloadHash,
		].join("\n");
		const stringToSign = [
			ALGORITHM,
			input.datetime,
			credentialScope,
			createHash("sha256").update(canonicalRequest).digest("hex"),
		].join("\n");
		return createHmac("sha256", kSigning).update(stringToSign).digest("hex");
	};
	// The signer saw the URL's host; behind a proxy the Host header may be the one it saw instead.
	const hosts = [url.host];
	const hostHeader = request.headers.get("host");
	if (hostHeader && hostHeader !== url.host) hosts.push(hostHeader);
	if (!hosts.some((host) => sameHex(input.signature, signatureFor(host)))) {
		throw new S3Error(
			403,
			"SignatureDoesNotMatch",
			"The request signature we calculated does not match the signature you provided. Check your key and signing method.",
		);
	}
	return { payloadHash: input.payloadHash };
}

// ---------------------------------------------------------------------------
// Request helpers

const HEX_SHA256 = /^[0-9a-f]{64}$/;

/** The hex SHA-256 the client vouched for in x-amz-content-sha256, when it isn't UNSIGNED-PAYLOAD. */
function payloadSha256(auth: AuthResult): string | undefined {
	if (auth.payloadHash === UNSIGNED) return undefined;
	if (HEX_SHA256.test(auth.payloadHash)) return auth.payloadHash;
	throw new S3Error(
		501,
		"NotImplemented",
		`x-amz-content-sha256 "${auth.payloadHash}" is not supported; sign the payload or use UNSIGNED-PAYLOAD.`,
	);
}

/** Content-MD5 (base64) as hex. */
function contentMd5(request: Request): string | undefined {
	const header = request.headers.get("content-md5");
	if (!header) return undefined;
	const bytes = Buffer.from(header, "base64");
	if (bytes.length !== 16)
		throw new S3Error(400, "InvalidDigest", "The Content-MD5 you specified was invalid.");
	return bytes.toString("hex");
}

function customMetadata(headers: Headers): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [name, value] of headers) {
		if (name.startsWith("x-amz-meta-")) out[name.slice("x-amz-meta-".length)] = value;
	}
	return out;
}

const HTTP_METADATA_HEADERS = [
	"content-type",
	"content-language",
	"content-disposition",
	"content-encoding",
	"cache-control",
	"expires",
];

function httpMetadataHeaders(request: Request): Headers {
	const out = new Headers();
	for (const name of HTTP_METADATA_HEADERS) {
		const value = request.headers.get(name);
		if (value !== null) out.set(name, value);
	}
	return out;
}

async function readSmallBody(request: Request, limit: number): Promise<Buffer> {
	if (!request.body) return Buffer.alloc(0);
	const chunks: Uint8Array[] = [];
	let size = 0;
	const reader = request.body.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > limit) {
			await reader.cancel().catch(() => undefined);
			throw new S3Error(400, "MaxMessageLengthExceeded", "Your request was too big.");
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks);
}

function parseCompleteXml(xml: string): { partNumber: number; etag: string }[] {
	if (!/<CompleteMultipartUpload(?:\s[^>]*)?>[\s\S]*<\/CompleteMultipartUpload>/.test(xml)) {
		throw new S3Error(
			400,
			"MalformedXML",
			"The XML you provided was not well-formed or did not validate against our published schema.",
		);
	}
	const parts: { partNumber: number; etag: string }[] = [];
	for (const block of xml.matchAll(/<Part(?:\s[^>]*)?>([\s\S]*?)<\/Part>/g)) {
		const inner = block[1] ?? "";
		const partNumber = /<PartNumber>\s*(\d+)\s*<\/PartNumber>/.exec(inner)?.[1];
		const etag = /<ETag>([\s\S]*?)<\/ETag>/.exec(inner)?.[1];
		if (partNumber === undefined || etag === undefined) {
			throw new S3Error(
				400,
				"MalformedXML",
				"The XML you provided was not well-formed or did not validate against our published schema.",
			);
		}
		parts.push({ partNumber: Number(partNumber), etag: decodeXml(etag.trim()) });
	}
	if (parts.length === 0) throw new S3Error(400, "InvalidRequest", "You must specify at least one part");
	return parts;
}

function rangeNotSatisfiable(size: number): S3Error {
	return new S3Error(416, "InvalidRange", "The requested range is not satisfiable", {
		"content-range": unsatisfiableContentRange(size),
	});
}

const RESPONSE_OVERRIDES: [string, string][] = [
	["response-content-type", "content-type"],
	["response-content-language", "content-language"],
	["response-expires", "expires"],
	["response-cache-control", "cache-control"],
	["response-content-disposition", "content-disposition"],
	["response-content-encoding", "content-encoding"],
];

function storeError(error: unknown, bodyChecksum: "sha256" | "md5" | null): S3Error {
	if (error instanceof S3Error) return error;
	if (error instanceof R2StoreError) {
		if (error.code === "BadDigest" && bodyChecksum === "sha256") {
			return new S3Error(
				400,
				"XAmzContentSHA256Mismatch",
				"The provided 'x-amz-content-sha256' header does not match what was computed.",
			);
		}
		if (error.code === "BadDigest") {
			return new S3Error(400, "BadDigest", "The Content-MD5 you specified did not match what we received.");
		}
		const messages: Partial<Record<string, string>> = {
			NoSuchKey: "The specified key does not exist.",
			NoSuchUpload:
				"The specified multipart upload does not exist. The upload ID might be invalid, or the multipart upload might have been aborted or completed.",
			InvalidPart:
				"One or more of the specified parts could not be found. The part might not have been uploaded, or the specified entity tag might not have matched the part's entity tag.",
			InvalidPartOrder: "The list of parts was not in ascending order. Parts must be ordered by part number.",
		};
		return new S3Error(error.status, error.code, messages[error.code] ?? error.message);
	}
	throw error;
}

// ---------------------------------------------------------------------------

export function createS3Handler(opts: S3HandlerOptions): (request: Request) => Promise<Response> {
	const basePath = opts.basePath.replace(/\/+$/, "");
	const { store } = opts;
	const binding = store.binding;

	const corsOrigin = (request: Request): string | null => {
		const origin = request.headers.get("origin");
		if (!origin) return null;
		return opts.allowedOrigins.includes(origin) || opts.allowedOrigins.includes("*") ? origin : null;
	};

	const withCors = (request: Request, response: Response): Response => {
		const origin = corsOrigin(request);
		if (!origin) return response;
		response.headers.set("access-control-allow-origin", origin);
		response.headers.set("access-control-expose-headers", CORS_EXPOSE);
		response.headers.append("vary", "Origin");
		return response;
	};

	const preflight = (request: Request): Response => {
		const origin = corsOrigin(request);
		const method = request.headers.get("access-control-request-method")?.toUpperCase();
		if (!origin || !method || !CORS_METHODS.split(", ").includes(method)) {
			return xmlResponse(
				403,
				"<Error><Code>AccessForbidden</Code><Message>CORSResponse: This CORS request is not allowed. " +
					"This is usually because the evalution of Origin, request method / Access-Control-Request-Method or " +
					"Access-Control-Request-Headers are not whitelisted by the resource's CORS spec.</Message></Error>",
				{ vary: "Origin" },
			);
		}
		const headers: Record<string, string> = {
			"access-control-allow-origin": origin,
			"access-control-allow-methods": CORS_METHODS,
			"access-control-expose-headers": CORS_EXPOSE,
			"access-control-max-age": "3600",
			vary: "Origin, Access-Control-Request-Headers, Access-Control-Request-Method",
		};
		const requested = request.headers.get("access-control-request-headers");
		if (requested) headers["access-control-allow-headers"] = requested;
		// Chrome's Private Network Access: a public page calling a loopback server.
		if (request.headers.get("access-control-request-private-network") === "true") {
			headers["access-control-allow-private-network"] = "true";
		}
		return new Response(null, { status: 204, headers });
	};

	const errorResponse = (request: Request, error: S3Error, resource: string): Response => {
		const requestId = randomBytes(8).toString("hex").toUpperCase();
		const headers = { "x-amz-request-id": requestId, ...error.headers };
		if (request.method === "HEAD") {
			return new Response(null, { status: error.status, headers });
		}
		return xmlResponse(
			error.status,
			`<Error><Code>${escapeXml(error.code)}</Code><Message>${escapeXml(error.message)}</Message>` +
				`<Resource>${escapeXml(resource)}</Resource><RequestId>${requestId}</RequestId></Error>`,
			headers,
		);
	};

	const getObject = async (request: Request, url: URL, key: string): Promise<Response> => {
		const head = await binding.head(key);
		if (!head) throw new S3Error(404, "NoSuchKey", "The specified key does not exist.");
		const range = parseByteRange(request.headers.get("range"), head.size);
		if (range === "unsatisfiable") throw rangeNotSatisfiable(head.size);
		const headers = new Headers();
		head.writeHttpMetadata(headers);
		if (!headers.has("content-type")) headers.set("content-type", "application/octet-stream");
		for (const [name, value] of Object.entries(head.customMetadata)) headers.set(`x-amz-meta-${name}`, value);
		for (const [param, header] of RESPONSE_OVERRIDES) {
			const value = url.searchParams.get(param);
			if (value !== null) headers.set(header, value);
		}
		headers.set("etag", head.httpEtag);
		headers.set("last-modified", head.uploaded.toUTCString());
		headers.set("accept-ranges", "bytes");
		const length = range ? range.end - range.start + 1 : head.size;
		headers.set("content-length", String(length));
		if (range) headers.set("content-range", `bytes ${range.start}-${range.end}/${head.size}`);
		const status = range ? 206 : 200;
		if (request.method === "HEAD") return new Response(null, { status, headers });
		const object = await binding.get(key, {
			range: range ? { offset: range.start, length } : undefined,
			onlyIf: { etagMatches: head.etag },
		});
		if (!object || !("body" in object)) {
			// Replaced or deleted between head and get.
			throw new S3Error(503, "SlowDown", "The object changed while it was being read; retry.");
		}
		return new Response(object.body, { status, headers });
	};

	const putObject = async (request: Request, key: string, auth: AuthResult): Promise<Response> => {
		if (request.headers.has("x-amz-copy-source")) {
			throw new S3Error(501, "NotImplemented", "CopyObject is not implemented by the local S3 endpoint.");
		}
		const sha256 = payloadSha256(auth);
		const md5 = contentMd5(request);
		let object: Awaited<ReturnType<typeof binding.put>>;
		try {
			object = await binding.put(key, request.body, {
				httpMetadata: httpMetadataHeaders(request),
				customMetadata: customMetadata(request.headers),
				sha256,
				md5,
			});
		} catch (error) {
			throw storeError(error, sha256 ? "sha256" : md5 ? "md5" : null);
		}
		return new Response(null, { status: 200, headers: { etag: object?.httpEtag ?? "" } });
	};

	const initiate = (request: Request, key: string): Response => {
		const headers = httpMetadataHeaders(request);
		const upload = store.createMultipart(key, {
			contentType: headers.get("content-type") ?? undefined,
			customMetadata: customMetadata(request.headers),
		});
		return xmlResponse(
			200,
			`<InitiateMultipartUploadResult xmlns="${XMLNS}"><Bucket>${escapeXml(opts.bucket)}</Bucket>` +
				`<Key>${escapeXml(key)}</Key><UploadId>${escapeXml(upload)}</UploadId></InitiateMultipartUploadResult>`,
		);
	};

	const requireUploadFor = (uploadId: string, key: string): void => {
		if (store.multipartKey(uploadId) !== key) {
			throw storeError(new R2StoreError("NoSuchUpload", "no such upload"), null);
		}
	};

	const uploadPart = async (request: Request, url: URL, key: string, auth: AuthResult): Promise<Response> => {
		const uploadId = url.searchParams.get("uploadId") as string;
		const raw = url.searchParams.get("partNumber") as string;
		const partNumber = Number(raw);
		if (!/^\d+$/.test(raw) || partNumber < 1 || partNumber > 10_000) {
			throw new S3Error(
				400,
				"InvalidArgument",
				"Part number must be an integer between 1 and 10000, inclusive",
			);
		}
		if (request.headers.has("x-amz-copy-source")) {
			throw new S3Error(501, "NotImplemented", "UploadPartCopy is not implemented by the local S3 endpoint.");
		}
		requireUploadFor(uploadId, key);
		const sha256 = payloadSha256(auth);
		const md5 = contentMd5(request);
		try {
			const part = await store.uploadPart(uploadId, partNumber, request.body ?? new Uint8Array(0), {
				sha256,
				md5,
			});
			return new Response(null, { status: 200, headers: { etag: `"${part.etag}"` } });
		} catch (error) {
			throw storeError(error, sha256 ? "sha256" : md5 ? "md5" : null);
		}
	};

	const listParts = (url: URL, key: string): Response => {
		const uploadId = url.searchParams.get("uploadId") as string;
		requireUploadFor(uploadId, key);
		const maxRaw = url.searchParams.get("max-parts");
		const markerRaw = url.searchParams.get("part-number-marker");
		const maxParts = maxRaw === null ? 1000 : Number(maxRaw);
		const marker = markerRaw === null || markerRaw === "" ? 0 : Number(markerRaw);
		if (!Number.isInteger(maxParts) || maxParts < 0 || !Number.isInteger(marker) || marker < 0) {
			throw new S3Error(
				400,
				"InvalidArgument",
				"max-parts and part-number-marker must be non-negative integers.",
			);
		}
		let all: ReturnType<typeof store.listParts>;
		try {
			all = store.listParts(uploadId);
		} catch (error) {
			throw storeError(error, null);
		}
		const after = all.filter((p) => p.partNumber > marker);
		const page = after.slice(0, Math.min(maxParts, 1000));
		const truncated = after.length > page.length;
		const next = page.at(-1)?.partNumber ?? marker;
		const parts = page
			.map(
				(p) =>
					`<Part><PartNumber>${p.partNumber}</PartNumber><LastModified>${p.lastModified.toISOString()}</LastModified>` +
					`<ETag>${escapeXml(`"${p.etag}"`)}</ETag><Size>${p.size}</Size></Part>`,
			)
			.join("");
		return xmlResponse(
			200,
			`<ListPartsResult xmlns="${XMLNS}"><Bucket>${escapeXml(opts.bucket)}</Bucket><Key>${escapeXml(key)}</Key>` +
				`<UploadId>${escapeXml(uploadId)}</UploadId><PartNumberMarker>${marker}</PartNumberMarker>` +
				`<NextPartNumberMarker>${next}</NextPartNumberMarker><MaxParts>${maxParts}</MaxParts>` +
				`<IsTruncated>${truncated}</IsTruncated><StorageClass>STANDARD</StorageClass>${parts}</ListPartsResult>`,
		);
	};

	const complete = async (request: Request, url: URL, key: string, auth: AuthResult): Promise<Response> => {
		const uploadId = url.searchParams.get("uploadId") as string;
		requireUploadFor(uploadId, key);
		const body = await readSmallBody(request, MAX_XML_BYTES);
		const sha256 = payloadSha256(auth);
		if (sha256 && createHash("sha256").update(body).digest("hex") !== sha256) {
			throw storeError(new R2StoreError("BadDigest", "mismatch"), "sha256");
		}
		const parts = parseCompleteXml(body.toString("utf8"));
		let etag: string;
		try {
			etag = (await store.completeMultipart(uploadId, parts)).etag;
		} catch (error) {
			throw storeError(error, null);
		}
		const location = new URL(url.pathname, url.origin).toString();
		return xmlResponse(
			200,
			`<CompleteMultipartUploadResult xmlns="${XMLNS}"><Location>${escapeXml(location)}</Location>` +
				`<Bucket>${escapeXml(opts.bucket)}</Bucket><Key>${escapeXml(key)}</Key>` +
				`<ETag>${escapeXml(`"${etag}"`)}</ETag></CompleteMultipartUploadResult>`,
		);
	};

	const abort = (url: URL, key: string): Response => {
		const uploadId = url.searchParams.get("uploadId") as string;
		requireUploadFor(uploadId, key);
		try {
			store.abortMultipart(uploadId);
		} catch (error) {
			throw storeError(error, null);
		}
		return new Response(null, { status: 204 });
	};

	const route = async (request: Request, url: URL): Promise<Response> => {
		const prefix = `${basePath}/`;
		if (!url.pathname.startsWith(prefix))
			throw new S3Error(404, "NoSuchBucket", "The specified bucket does not exist");
		const rest = url.pathname.slice(prefix.length);
		const slash = rest.indexOf("/");
		let bucket: string;
		let key: string;
		try {
			bucket = decodeURIComponent(slash === -1 ? rest : rest.slice(0, slash));
			key =
				slash === -1
					? ""
					: rest
							.slice(slash + 1)
							.split("/")
							.map(decodeURIComponent)
							.join("/");
		} catch {
			throw new S3Error(400, "InvalidURI", "Couldn't parse the specified URI.");
		}

		const auth = authenticate(request, url, opts, Date.now());

		if (bucket !== opts.bucket) throw new S3Error(404, "NoSuchBucket", "The specified bucket does not exist");
		if (!key)
			throw new S3Error(
				501,
				"NotImplemented",
				"Bucket operations are not implemented by the local S3 endpoint.",
			);

		const q = url.searchParams;
		const method = request.method.toUpperCase();
		try {
			if (method === "POST" && q.has("uploads")) return initiate(request, key);
			if (method === "POST" && q.has("uploadId")) return await complete(request, url, key, auth);
			if (method === "PUT" && q.has("uploadId") && q.has("partNumber")) {
				return await uploadPart(request, url, key, auth);
			}
			if (method === "GET" && q.has("uploadId")) return listParts(url, key);
			if (method === "DELETE" && q.has("uploadId")) return abort(url, key);
			if (method === "GET" || method === "HEAD") return await getObject(request, url, key);
			if (method === "PUT") return await putObject(request, key, auth);
			if (method === "DELETE") {
				await binding.delete(key);
				return new Response(null, { status: 204 });
			}
		} catch (error) {
			throw storeError(error, null);
		}
		throw new S3Error(405, "MethodNotAllowed", "The specified method is not allowed against this resource.");
	};

	return async (request: Request): Promise<Response> => {
		if (request.method.toUpperCase() === "OPTIONS") return preflight(request);
		const url = new URL(request.url);
		let response: Response;
		try {
			response = await route(request, url);
		} catch (error) {
			const s3Error =
				error instanceof S3Error
					? error
					: new S3Error(500, "InternalError", error instanceof Error ? error.message : String(error));
			// Don't leave an unread request body behind (a refused part upload).
			await request.body?.cancel().catch(() => undefined);
			response = errorResponse(request, s3Error, url.pathname);
		}
		return withCors(request, response);
	};
}
