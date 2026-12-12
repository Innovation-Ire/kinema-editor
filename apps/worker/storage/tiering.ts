// R2 storage classes: moving one object between Standard and Infrequent
// Access in place, the team's lifecycle policy as R2 lifecycle rules, and the
// cron step that records classes lifecycle rules changed behind our back.
//
// In-place moves use R2's S3 API (aws4fetch, the same credentials as
// apps/worker/storage/r2.ts): CopyObject onto the same key with
// x-amz-storage-class for objects up to 5 GiB, and for larger ones a
// multipart upload onto the same key whose parts are UploadPartCopy ranges of
// the current object (the old object stays readable until Complete swaps the
// new one in). Verified against real R2 (apps/worker/test/storage-tiering.test.ts
// has the mocked logic; the live check is described in docs).
//
// Lifecycle rules are written with Cloudflare's REST API
// (PUT /accounts/{account}/r2/buckets/{bucket}/lifecycle), which replaces the
// whole rule set: rules Kinema didn't create (the default multipart-abort
// rule) are read first and kept.
import { AwsClient } from "aws4fetch";
import { and, asc, eq, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import type { StorageClass } from "#shared/contract.ts";
import { type LifecycleRule, lifecycleRuleSchema, type StoragePolicy } from "#shared/schemas/storage.ts";
import type { Db } from "../db/client.ts";
import { videoFiles, videos } from "../db/schema.ts";
import { objectUrl, R2Error, xmlText } from "./r2.ts";

// ---------------------------------------------------------------------------
// The S3 client. Tests pass their own `fetch`.

export type S3Fetch = (url: string, init: RequestInit) => Promise<Response>;

const clients = new WeakMap<object, AwsClient>();

export function s3Fetch(env: Env): S3Fetch {
	let aws = clients.get(env);
	if (!aws) {
		aws = new AwsClient({
			accessKeyId: env.R2_ACCESS_KEY_ID,
			secretAccessKey: env.R2_SECRET_ACCESS_KEY,
			service: "s3",
			region: "auto",
			retries: 2,
		});
		clients.set(env, aws);
	}
	const client = aws;
	return (url, init) => client.fetch(url, init);
}

/** S3 names for the classes. */
export const S3_STORAGE_CLASS: Record<StorageClass, string> = {
	Standard: "STANDARD",
	InfrequentAccess: "STANDARD_IA",
};

async function send(fetchS3: S3Fetch, url: URL, init: RequestInit): Promise<string> {
	const res = await fetchS3(url.toString(), init);
	const text = await res.text();
	// CopyObject, UploadPartCopy and Complete can answer 200 with an <Error> body.
	if (!res.ok || /^\s*(<\?xml[^>]*>\s*)?<Error>/.test(text)) {
		const code = xmlText(text, "Code") ?? `http_${res.status}`;
		const message = xmlText(text, "Message") ?? `R2 request failed with HTTP ${res.status}.`;
		throw new R2Error(res.ok ? 500 : res.status, code, message);
	}
	return text;
}

/** `x-amz-copy-source`: /bucket/key, each key segment encoded. */
export function copySource(env: Env, key: string): string {
	return `/${encodeURIComponent(env.R2_BUCKET_NAME)}/${key.split("/").map(encodeURIComponent).join("/")}`;
}

/** Objects up to 5 GiB: one CopyObject onto itself with the new class (metadata copied as is). */
export async function copyObjectToClass(
	env: Env,
	fetchS3: S3Fetch,
	key: string,
	storageClass: StorageClass,
): Promise<void> {
	await send(fetchS3, objectUrl(env, key), {
		method: "PUT",
		headers: {
			"x-amz-copy-source": copySource(env, key),
			"x-amz-storage-class": S3_STORAGE_CLASS[storageClass],
			"x-amz-metadata-directive": "COPY",
		},
	});
}

export type ObjectHeaders = {
	contentType: string | null;
	contentDisposition: string | null;
	cacheControl: string | null;
	contentEncoding: string | null;
	contentLanguage: string | null;
	customMetadata: Record<string, string>;
};

/** What a multipart copy must restate (CreateMultipartUpload doesn't copy metadata). */
export async function readObjectHeaders(
	env: Env,
	key: string,
): Promise<{ size: number; headers: ObjectHeaders } | null> {
	const head = await env.BUCKET.head(key);
	if (!head) return null;
	return {
		size: head.size,
		headers: {
			contentType: head.httpMetadata?.contentType ?? null,
			contentDisposition: head.httpMetadata?.contentDisposition ?? null,
			cacheControl: head.httpMetadata?.cacheControl ?? null,
			contentEncoding: head.httpMetadata?.contentEncoding ?? null,
			contentLanguage: head.httpMetadata?.contentLanguage ?? null,
			customMetadata: head.customMetadata ?? {},
		},
	};
}

export async function startClassCopy(
	env: Env,
	fetchS3: S3Fetch,
	key: string,
	storageClass: StorageClass,
	headers: ObjectHeaders,
): Promise<string> {
	const h: Record<string, string> = { "x-amz-storage-class": S3_STORAGE_CLASS[storageClass] };
	if (headers.contentType) h["Content-Type"] = headers.contentType;
	if (headers.contentDisposition) h["Content-Disposition"] = headers.contentDisposition;
	if (headers.cacheControl) h["Cache-Control"] = headers.cacheControl;
	if (headers.contentEncoding) h["Content-Encoding"] = headers.contentEncoding;
	if (headers.contentLanguage) h["Content-Language"] = headers.contentLanguage;
	for (const [name, value] of Object.entries(headers.customMetadata)) h[`x-amz-meta-${name}`] = value;
	const xml = await send(fetchS3, objectUrl(env, key, { uploads: "" }), { method: "POST", headers: h });
	const uploadId = xmlText(xml, "UploadId");
	if (!uploadId) throw new R2Error(500, "missing_upload_id", "R2 did not return an UploadId.");
	return uploadId;
}

/** UploadPartCopy of bytes [start, end] (inclusive) of the object onto part `partNumber`. Returns the ETag. */
export async function copyPart(
	env: Env,
	fetchS3: S3Fetch,
	key: string,
	uploadId: string,
	partNumber: number,
	start: number,
	end: number,
): Promise<string> {
	const xml = await send(fetchS3, objectUrl(env, key, { partNumber: String(partNumber), uploadId }), {
		method: "PUT",
		headers: {
			"x-amz-copy-source": copySource(env, key),
			"x-amz-copy-source-range": `bytes=${start}-${end}`,
		},
	});
	const etag = xmlText(xml, "ETag");
	if (!etag) throw new R2Error(500, "missing_etag", `R2 returned no ETag for copied part ${partNumber}.`);
	return etag;
}

export async function completeClassCopy(
	env: Env,
	fetchS3: S3Fetch,
	key: string,
	uploadId: string,
	parts: { partNumber: number; etag: string }[],
): Promise<void> {
	const body = [...parts]
		.sort((a, b) => a.partNumber - b.partNumber)
		.map(
			(p) =>
				`<Part><PartNumber>${p.partNumber}</PartNumber><ETag>"${p.etag.replaceAll('"', "")}"</ETag></Part>`,
		)
		.join("");
	await send(fetchS3, objectUrl(env, key, { uploadId }), {
		method: "POST",
		headers: { "Content-Type": "application/xml" },
		body: `<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${body}</CompleteMultipartUpload>`,
	});
}

export async function abortClassCopy(
	env: Env,
	fetchS3: S3Fetch,
	key: string,
	uploadId: string,
): Promise<void> {
	try {
		await send(fetchS3, objectUrl(env, key, { uploadId }), { method: "DELETE" });
	} catch (error) {
		if (error instanceof R2Error && (error.status === 404 || error.code === "NoSuchUpload")) return;
		throw error;
	}
}

/** Part size for a multipart copy: 512 MiB, more for objects that would need over 10,000 parts. */
export function copyPartSize(size: number): number {
	const MiB = 1024 ** 2;
	let part = 512 * MiB;
	while (Math.ceil(size / part) > 10_000) part *= 2;
	return part;
}

/** Checkpoint of a multipart class copy, kept in storage_jobs.state. */
export type ClassCopyState = {
	uploadId: string;
	partSize: number;
	/** partNumber -> ETag of parts already copied. */
	parts: Record<string, string>;
};

/**
 * Copies parts until all are done or `deadline` passes, saving after each
 * part. Returns the new state and whether every part is copied.
 */
export async function copyPartsUntil(
	env: Env,
	fetchS3: S3Fetch,
	key: string,
	size: number,
	state: ClassCopyState,
	deadline: number,
	now: () => number,
	save: (state: ClassCopyState, bytesDone: number) => Promise<void>,
): Promise<{ state: ClassCopyState; done: boolean }> {
	const partCount = Math.ceil(size / state.partSize);
	const parts = { ...state.parts };
	const bytesDone = () =>
		Object.keys(parts).reduce(
			(sum, n) => sum + Math.min(state.partSize, size - (Number(n) - 1) * state.partSize),
			0,
		);
	for (let n = 1; n <= partCount; n++) {
		if (parts[n]) continue;
		if (now() >= deadline) return { state: { ...state, parts }, done: false };
		const start = (n - 1) * state.partSize;
		const end = Math.min(size, start + state.partSize) - 1;
		parts[n] = await copyPart(env, fetchS3, key, state.uploadId, n, start, end);
		await save({ ...state, parts }, bytesDone());
	}
	return { state: { ...state, parts }, done: true };
}

// ---------------------------------------------------------------------------
// Lifecycle policy -> R2 lifecycle rules

/** Kinema's own rules are named with this prefix; anything else in the bucket is kept as it is. */
export const KINEMA_RULE_PREFIX = "kinema-";
const DAY_SECONDS = 86_400;

export function kindPrefix(kind: "raw" | "cut"): string {
	return kind === "raw" ? "raw/" : "cuts/";
}

/** The bucket's whole rule set for a policy: the non-Kinema rules as they are, then Kinema's. */
export function buildLifecycleRules(
	policy: StoragePolicy,
	existing: readonly LifecycleRule[],
): LifecycleRule[] {
	const kept = existing.filter((r) => !r.id.startsWith(KINEMA_RULE_PREFIX));
	const ours: LifecycleRule[] = policy.rules.map((rule) => ({
		id: `${KINEMA_RULE_PREFIX}${rule.id}`,
		enabled: rule.enabled,
		conditions: { prefix: kindPrefix(rule.kind) },
		storageClassTransitions: [
			{
				condition: { type: "Age", maxAge: rule.infrequentAccessAfterDays * DAY_SECONDS },
				storageClass: "InfrequentAccess",
			},
		],
	}));
	return [...kept, ...ours];
}

/** The same rules as wrangler commands (for applying by hand). */
export function wranglerCommands(
	policy: StoragePolicy,
	bucket: string,
	existing: readonly LifecycleRule[],
): string[] {
	const out: string[] = [];
	for (const rule of existing.filter((r) => r.id.startsWith(KINEMA_RULE_PREFIX))) {
		if (!policy.rules.some((p) => `${KINEMA_RULE_PREFIX}${p.id}` === rule.id)) {
			out.push(`wrangler r2 bucket lifecycle remove ${bucket} --name ${rule.id}`);
		}
	}
	for (const rule of policy.rules) {
		const name = `${KINEMA_RULE_PREFIX}${rule.id}`;
		if (existing.some((r) => r.id === name))
			out.push(`wrangler r2 bucket lifecycle remove ${bucket} --name ${name}`);
		if (!rule.enabled) continue;
		out.push(
			`wrangler r2 bucket lifecycle add ${bucket} ${name} ${kindPrefix(rule.kind)} --ia-transition-days ${rule.infrequentAccessAfterDays} --force`,
		);
	}
	return out;
}

export type LifecycleApi = {
	accountId: string;
	token: string;
	bucket: string;
	fetch: (url: string, init: RequestInit) => Promise<Response>;
};

/** The REST API credentials, when the Worker has them (secret R2_LIFECYCLE_API_TOKEN). */
export function lifecycleApi(env: Env, fetchImpl: typeof fetch = fetch): LifecycleApi | null {
	const token = (env as Env & { R2_LIFECYCLE_API_TOKEN?: string }).R2_LIFECYCLE_API_TOKEN;
	if (!token || !env.CLOUDFLARE_ACCOUNT_ID) return null;
	return {
		accountId: env.CLOUDFLARE_ACCOUNT_ID,
		token,
		bucket: env.R2_BUCKET_NAME,
		fetch: (u, i) => fetchImpl(u, i),
	};
}

function lifecycleUrl(api: LifecycleApi): string {
	return `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(api.accountId)}/r2/buckets/${encodeURIComponent(api.bucket)}/lifecycle`;
}

async function lifecycleCall(api: LifecycleApi, init: RequestInit): Promise<unknown> {
	const res = await api.fetch(lifecycleUrl(api), {
		...init,
		headers: { Authorization: `Bearer ${api.token}`, "Content-Type": "application/json" },
	});
	const body = (await res.json().catch(() => null)) as {
		success?: boolean;
		result?: unknown;
		errors?: { message?: string }[];
	} | null;
	if (!res.ok || !body?.success) {
		const message = body?.errors?.map((e) => e.message).join("; ") || `HTTP ${res.status}`;
		throw new R2Error(res.status, "lifecycle_api", `Cloudflare lifecycle API: ${message}`);
	}
	return body.result;
}

export async function getLifecycleRules(api: LifecycleApi): Promise<LifecycleRule[]> {
	const result = (await lifecycleCall(api, { method: "GET" })) as { rules?: unknown[] } | null;
	const rules: LifecycleRule[] = [];
	for (const raw of result?.rules ?? []) {
		const parsed = lifecycleRuleSchema.safeParse(raw);
		if (parsed.success) rules.push(parsed.data);
		else
			throw new R2Error(
				500,
				"lifecycle_api",
				"The bucket has a lifecycle rule Kinema can't read; refusing to replace the set.",
			);
	}
	return rules;
}

export async function putLifecycleRules(api: LifecycleApi, rules: readonly LifecycleRule[]): Promise<void> {
	await lifecycleCall(api, { method: "PUT", body: JSON.stringify({ rules }) });
}

/** What R2 creates on every bucket; assumed when the rules can't be read. */
export const DEFAULT_ABORT_RULE: LifecycleRule = {
	id: "Default Multipart Abort Rule",
	enabled: true,
	conditions: {},
	abortMultipartUploadsTransition: { condition: { type: "Age", maxAge: 7 * DAY_SECONDS } },
};

// ---------------------------------------------------------------------------
// Cron: record classes the lifecycle rules changed.

export const CLASS_SYNC_BATCH = 200;
/** A file is checked at most this often. */
export const CLASS_SYNC_INTERVAL_MS = 24 * 3_600_000;

export type ClassChange = { videoId: string; role: "source" | "proxy"; from: StorageClass; to: StorageClass };

/**
 * Checks up to CLASS_SYNC_BATCH ready files whose class may have changed:
 * those still recorded as Standard (lifecycle rules only move objects to
 * Infrequent Access), least recently checked first, at most once a day each.
 * Returns the files whose class changed; the caller emits events.
 */
export async function syncStorageClasses(env: Env, db: Db, now = Date.now()): Promise<ClassChange[]> {
	const due = await db
		.select({
			videoId: videoFiles.videoId,
			role: videoFiles.role,
			key: videoFiles.key,
			storageClass: videoFiles.storageClass,
			checkedAt: videoFiles.storageClassCheckedAt,
		})
		.from(videoFiles)
		.innerJoin(videos, eq(videos.id, videoFiles.videoId))
		.where(
			and(
				eq(videoFiles.status, "ready"),
				isNotNull(videoFiles.key),
				eq(videoFiles.storageClass, "Standard"),
				or(
					isNull(videoFiles.storageClassCheckedAt),
					lt(videoFiles.storageClassCheckedAt, now - CLASS_SYNC_INTERVAL_MS),
				),
			),
		)
		.orderBy(asc(sql`coalesce(${videoFiles.storageClassCheckedAt}, 0)`))
		.limit(CLASS_SYNC_BATCH)
		.all();
	const changes: ClassChange[] = [];
	for (const file of due) {
		if (!file.key) continue;
		let actual: StorageClass | null = null;
		try {
			const head = await env.BUCKET.head(file.key);
			actual = head ? (head.storageClass === "InfrequentAccess" ? "InfrequentAccess" : "Standard") : null;
		} catch (error) {
			console.warn("storage class sync: head failed", file.videoId, file.role, error);
			continue;
		}
		const changed = actual !== null && actual !== file.storageClass;
		// Compare-and-set on the class we read, so a move finishing meanwhile wins.
		await db
			.update(videoFiles)
			.set(
				changed && actual
					? { storageClass: actual, storageClassCheckedAt: now }
					: { storageClassCheckedAt: now },
			)
			.where(
				and(
					eq(videoFiles.videoId, file.videoId),
					eq(videoFiles.role, file.role),
					eq(videoFiles.storageClass, file.storageClass),
				),
			)
			.run();
		if (changed && actual)
			changes.push({ videoId: file.videoId, role: file.role, from: file.storageClass, to: actual });
	}
	return changes;
}
