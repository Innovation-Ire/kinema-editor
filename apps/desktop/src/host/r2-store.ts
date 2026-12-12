// The local R2: an R2Bucket-compatible binding (env.BUCKET) backed by a
// directory, shared with the S3 emulator (s3-emulator.ts) so binding and S3
// multipart uploads use one uploadId namespace, as on Cloudflare.
//
// Layout under `dir`:
//   store.sqlite              metadata (objects, multipart uploads, parts)
//   blobs/<random>            bytes of objects the store owns
//   multipart/<uploadId>/...  uploaded parts, one file per part upload
//   tmp/                      bodies being written; emptied on open
//
// An object is either an owned blob or a reference to a file elsewhere (a
// workspace file). References are never copied and never deleted: delete and
// overwrite drop only the mapping.
//
// The R2 types and R2StoreError are in r2-types.ts; Range headers, If-*
// conditions and etag comparison in http-range.ts. Objects and multipart
// uploads stay in one class: they share the SQLite transactions below.
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, mkdirSync, readdirSync, rmSync } from "node:fs";
import { open, rename, rm, stat, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { fileRangeStream } from "../shared/byte-range.ts";
import {
	bareEtag,
	conditionFromHeaders,
	conditionPasses,
	parseRangeHeader,
	resolveRange,
} from "./http-range.ts";
import {
	type Digest,
	type R2BucketShim,
	type R2GetOptions,
	type R2HttpMetadata,
	type R2ListOptions,
	type R2MultipartUploadShim,
	type R2ObjectBodyShim,
	type R2ObjectShim,
	type R2ObjectsShim,
	type R2PutOptions,
	type R2PutValue,
	R2StoreError,
} from "./r2-types.ts";
import type { LinkedFile, ObjectLocation } from "./types.ts";

type ObjectRow = {
	key: string;
	path: string;
	reference: number;
	size: number;
	etag: string;
	version: string;
	uploaded: number;
	http_metadata: string;
	custom_metadata: string;
	ref_mtime: number | null;
};

type UploadRow = {
	upload_id: string;
	key: string;
	http_metadata: string;
	custom_metadata: string;
	created: number;
	linked_path: string | null;
	linked_size: number | null;
	linked_part_size: number | null;
};

type PartRow = { part_number: number; file: string; etag: string; size: number; uploaded: number };

type WrittenBody = { size: number; digests: Map<string, Buffer> };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS objects (
	key TEXT PRIMARY KEY NOT NULL,
	path TEXT NOT NULL,
	reference INTEGER NOT NULL,
	size INTEGER NOT NULL,
	etag TEXT NOT NULL,
	version TEXT NOT NULL,
	uploaded INTEGER NOT NULL,
	http_metadata TEXT NOT NULL,
	custom_metadata TEXT NOT NULL,
	ref_mtime REAL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS uploads (
	upload_id TEXT PRIMARY KEY NOT NULL,
	key TEXT NOT NULL,
	http_metadata TEXT NOT NULL,
	custom_metadata TEXT NOT NULL,
	created INTEGER NOT NULL,
	linked_path TEXT,
	linked_size INTEGER,
	linked_part_size INTEGER
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS parts (
	upload_id TEXT NOT NULL,
	part_number INTEGER NOT NULL,
	file TEXT NOT NULL,
	etag TEXT NOT NULL,
	size INTEGER NOT NULL,
	uploaded INTEGER NOT NULL,
	PRIMARY KEY (upload_id, part_number)
) WITHOUT ROWID;
`;

const MAX_KEY_BYTES = 1024;
const MAX_PART_NUMBER = 10_000;
const UPLOAD_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** Sorts after every character, so `prefix + HIGH` skips every key that starts with `prefix`. */
const HIGH = "\u{10FFFF}";
const encoder = new TextEncoder();

const DIGESTS: Record<string, { algorithm: string; label: string }> = {
	md5: { algorithm: "md5", label: "MD5" },
	sha1: { algorithm: "sha1", label: "SHA-1" },
	sha256: { algorithm: "sha256", label: "SHA-256" },
	sha384: { algorithm: "sha384", label: "SHA-384" },
	sha512: { algorithm: "sha512", label: "SHA-512" },
};

function randomName(): string {
	return randomBytes(16).toString("hex");
}

function validateKey(key: unknown): string {
	if (typeof key !== "string" || key.length === 0) {
		throw new R2StoreError("InvalidArgument", "The object key must be a non-empty string.");
	}
	if (Buffer.byteLength(key) > MAX_KEY_BYTES) {
		throw new R2StoreError("InvalidArgument", "The object key is longer than 1024 bytes.");
	}
	return key;
}

function validatePartNumber(partNumber: number): void {
	if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > MAX_PART_NUMBER) {
		throw new R2StoreError("InvalidArgument", "Part numbers must be integers from 1 to 10000.");
	}
}

function digestBytes(value: Digest, label: string): Buffer {
	if (typeof value === "string") {
		if (!/^[0-9a-fA-F]*$/.test(value) || value.length % 2 !== 0) {
			throw new R2StoreError("InvalidArgument", `The ${label} checksum must be a hex string.`);
		}
		return Buffer.from(value, "hex");
	}
	if (value instanceof ArrayBuffer) return Buffer.from(value);
	return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
}
const HTTP_HEADERS: [keyof R2HttpMetadata, string][] = [
	["contentType", "content-type"],
	["contentLanguage", "content-language"],
	["contentDisposition", "content-disposition"],
	["contentEncoding", "content-encoding"],
	["cacheControl", "cache-control"],
];

function normalizeHttpMetadata(input: R2HttpMetadata | Headers | undefined): Record<string, string> {
	const out: Record<string, string> = {};
	if (!input) return out;
	if (input instanceof Headers) {
		for (const [field, header] of HTTP_HEADERS) {
			const value = input.get(header);
			if (value !== null) out[field] = value;
		}
		const expires = input.get("expires");
		if (expires !== null && !Number.isNaN(Date.parse(expires))) {
			out.cacheExpiry = new Date(expires).toISOString();
		}
		return out;
	}
	for (const [field] of HTTP_HEADERS) {
		const value = input[field];
		if (typeof value === "string") out[field] = value;
	}
	if (input.cacheExpiry instanceof Date) out.cacheExpiry = input.cacheExpiry.toISOString();
	return out;
}

function parseHttpMetadata(json: string): R2HttpMetadata {
	const raw = JSON.parse(json) as Record<string, string>;
	const out: R2HttpMetadata = {};
	for (const [field] of HTTP_HEADERS) {
		const value = raw[field];
		if (value !== undefined) (out as Record<string, string>)[field] = value;
	}
	if (raw.cacheExpiry) out.cacheExpiry = new Date(raw.cacheExpiry);
	return out;
}

function normalizeCustomMetadata(input: Record<string, string> | undefined): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [name, value] of Object.entries(input ?? {})) out[name] = String(value);
	return out;
}

function toBytes(chunk: unknown): Uint8Array {
	if (chunk instanceof Uint8Array) return chunk;
	if (typeof chunk === "string") return encoder.encode(chunk);
	if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
	if (ArrayBuffer.isView(chunk)) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
	throw new TypeError("R2 bodies must contain bytes (Uint8Array, ArrayBuffer or string chunks).");
}

async function* bodyChunks(value: R2PutValue): AsyncGenerator<Uint8Array> {
	if (value === null || value === undefined) return;
	if (typeof value === "string" || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
		yield toBytes(value);
		return;
	}
	const stream: ReadableStream = value instanceof Blob ? value.stream() : value;
	const reader = stream.getReader();
	try {
		for (;;) {
			const { done, value: chunk } = await reader.read();
			if (done) return;
			const bytes = toBytes(chunk);
			if (bytes.byteLength > 0) yield bytes;
		}
	} finally {
		reader.releaseLock();
	}
}

function encodeCursor(position: { key: string; prefix?: string }): string {
	return Buffer.from(JSON.stringify(position)).toString("base64url");
}

function decodeCursor(cursor: string): { key: string; prefix?: string } {
	try {
		const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString()) as {
			key?: unknown;
			prefix?: unknown;
		};
		if (typeof parsed.key !== "string") throw new Error("bad cursor");
		return typeof parsed.prefix === "string"
			? { key: parsed.key, prefix: parsed.prefix }
			: { key: parsed.key };
	} catch {
		throw new R2StoreError("InvalidArgument", "The list cursor is not valid.");
	}
}

function referenceEtag(path: string, size: number, mtimeMs: number): string {
	return `ref-${createHash("sha256").update(`${path}\0${size}\0${mtimeMs}`).digest("hex").slice(0, 16)}`;
}

/** Deterministic part ETag (32 hex, like an MD5) for a part of a linked file. */
function linkedPartEtag(file: { path: string; size: number; partSize: number }, partNumber: number): string {
	return createHash("md5")
		.update(`kinema-linked\0${file.path}\0${file.size}\0${file.partSize}\0${partNumber}`)
		.digest("hex");
}

function linkedParts(upload: UploadRow): { partNumber: number; etag: string; size: number }[] {
	const path = upload.linked_path as string;
	const size = upload.linked_size as number;
	const partSize = upload.linked_part_size as number;
	const count = Math.max(1, Math.ceil(size / partSize));
	const parts: { partNumber: number; etag: string; size: number }[] = [];
	for (let n = 1; n <= count; n++) {
		parts.push({
			partNumber: n,
			etag: linkedPartEtag({ path, size, partSize }, n),
			size: Math.min(partSize, size - (n - 1) * partSize),
		});
	}
	return parts;
}

// ---------------------------------------------------------------------------

export class R2Store {
	readonly binding: R2BucketShim;
	private readonly db: DatabaseSync;
	private readonly blobsDir: string;
	private readonly multipartDir: string;
	private readonly tmpDir: string;

	constructor(readonly dir: string) {
		this.blobsDir = join(dir, "blobs");
		this.multipartDir = join(dir, "multipart");
		this.tmpDir = join(dir, "tmp");
		for (const d of [dir, this.blobsDir, this.multipartDir]) mkdirSync(d, { recursive: true });
		rmSync(this.tmpDir, { recursive: true, force: true });
		mkdirSync(this.tmpDir, { recursive: true });
		this.db = new DatabaseSync(join(dir, "store.sqlite"));
		this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
		this.db.exec(SCHEMA);
		this.collectGarbage();
		this.binding = this.createBinding();
	}

	/** Removes blobs and part files no row points at (left by a crash between writing bytes and committing). */
	private collectGarbage(): void {
		const owned = new Set(
			(this.db.prepare("SELECT path FROM objects WHERE reference = 0").all() as { path: string }[]).map(
				(r) => r.path,
			),
		);
		for (const name of readdirSync(this.blobsDir)) {
			if (!owned.has(name)) rmSync(join(this.blobsDir, name), { force: true });
		}
		const uploads = new Set(
			(this.db.prepare("SELECT upload_id FROM uploads").all() as { upload_id: string }[]).map(
				(r) => r.upload_id,
			),
		);
		const partFiles = new Set(
			(
				this.db.prepare("SELECT upload_id, file FROM parts").all() as { upload_id: string; file: string }[]
			).map((r) => `${r.upload_id}/${r.file}`),
		);
		for (const uploadId of readdirSync(this.multipartDir)) {
			const uploadDir = join(this.multipartDir, uploadId);
			if (!uploads.has(uploadId)) {
				rmSync(uploadDir, { recursive: true, force: true });
				continue;
			}
			for (const file of readdirSync(uploadDir)) {
				if (!partFiles.has(`${uploadId}/${file}`)) rmSync(join(uploadDir, file), { force: true });
			}
		}
	}

	close(): void {
		this.db.close();
	}

	// -------------------------------------------------------------------------
	// Rows and transactions

	private transaction<T>(fn: () => T): T {
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const result = fn();
			this.db.exec("COMMIT");
			return result;
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	private objectRow(key: string): ObjectRow | null {
		return (this.db.prepare("SELECT * FROM objects WHERE key = ?").get(key) as ObjectRow | undefined) ?? null;
	}

	private uploadRow(uploadId: string): UploadRow | null {
		if (!UPLOAD_ID.test(uploadId)) return null;
		return (
			(this.db.prepare("SELECT * FROM uploads WHERE upload_id = ?").get(uploadId) as UploadRow | undefined) ??
			null
		);
	}

	private requireUpload(uploadId: string, key?: string): UploadRow {
		const upload = this.uploadRow(uploadId);
		if (!upload || (key !== undefined && upload.key !== key)) {
			throw new R2StoreError("NoSuchUpload", "The specified multipart upload does not exist.");
		}
		return upload;
	}

	private absolutePath(row: ObjectRow): string {
		return row.reference ? row.path : join(this.blobsDir, row.path);
	}

	/** The row with a reference's size and etag refreshed from disk; null when the referenced file is gone. */
	private async liveRow(key: string): Promise<ObjectRow | null> {
		const row = this.objectRow(key);
		if (!row?.reference) return row;
		let info: Awaited<ReturnType<typeof stat>>;
		try {
			info = await stat(row.path);
		} catch {
			return null;
		}
		if (!info.isFile()) return null;
		if (info.size === row.size && info.mtimeMs === row.ref_mtime) return row;
		const etag = referenceEtag(row.path, info.size, info.mtimeMs);
		this.db
			.prepare(
				"UPDATE objects SET size = ?, etag = ?, ref_mtime = ? WHERE key = ? AND path = ? AND reference = 1",
			)
			.run(info.size, etag, info.mtimeMs, key, row.path);
		return { ...row, size: info.size, etag, ref_mtime: info.mtimeMs };
	}

	private location(row: ObjectRow): ObjectLocation {
		const http = JSON.parse(row.http_metadata) as Record<string, string>;
		return {
			key: row.key,
			path: this.absolutePath(row),
			size: row.size,
			etag: row.etag,
			reference: row.reference === 1,
			contentType: http.contentType ?? null,
		};
	}

	/**
	 * Inserts or replaces the object row in one transaction. Returns the owned blob it displaced, if any, which
	 * the caller unlinks after the commit (a reference's file is never touched).
	 */
	private commitObject(row: ObjectRow): string | null {
		const old = this.objectRow(row.key);
		this.db
			.prepare(
				`INSERT INTO objects (key, path, reference, size, etag, version, uploaded, http_metadata, custom_metadata, ref_mtime)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT (key) DO UPDATE SET path = excluded.path, reference = excluded.reference, size = excluded.size,
					etag = excluded.etag, version = excluded.version, uploaded = excluded.uploaded,
					http_metadata = excluded.http_metadata, custom_metadata = excluded.custom_metadata,
					ref_mtime = excluded.ref_mtime`,
			)
			.run(
				row.key,
				row.path,
				row.reference,
				row.size,
				row.etag,
				row.version,
				row.uploaded,
				row.http_metadata,
				row.custom_metadata,
				row.ref_mtime,
			);
		return old && !old.reference && old.path !== row.path ? join(this.blobsDir, old.path) : null;
	}

	/** Streams `value` into a new temp file, hashing as it goes. Never buffers the whole body. */
	private async writeBody(value: R2PutValue, algorithms: string[]): Promise<WrittenBody & { tmp: string }> {
		const tmp = join(this.tmpDir, randomName());
		const hashes = new Map(algorithms.map((a) => [a, createHash(a)]));
		let size = 0;
		// Open before streaming so a failed body can't race the file's creation past the unlink below.
		const handle = await open(tmp, "wx");
		try {
			await pipeline(
				bodyChunks(value),
				async function* (source: AsyncIterable<Uint8Array>) {
					for await (const chunk of source) {
						size += chunk.byteLength;
						for (const hash of hashes.values()) hash.update(chunk);
						yield chunk;
					}
				},
				handle.createWriteStream(),
			);
		} catch (error) {
			await handle.close().catch(() => undefined);
			await unlink(tmp).catch(() => undefined);
			throw error;
		}
		const digests = new Map<string, Buffer>();
		for (const [algorithm, hash] of hashes) digests.set(algorithm, hash.digest());
		return { tmp, size, digests };
	}

	// -------------------------------------------------------------------------
	// Public store API

	locate(key: string): ObjectLocation | null {
		const row = this.objectRow(key);
		return row ? this.location(row) : null;
	}

	async putReference(
		key: string,
		path: string,
		opts: { contentType?: string } = {},
	): Promise<ObjectLocation> {
		validateKey(key);
		const absolute = resolve(path);
		const info = await stat(absolute);
		if (!info.isFile()) throw new R2StoreError("InvalidArgument", `${absolute} is not a file.`);
		const row: ObjectRow = {
			key,
			path: absolute,
			reference: 1,
			size: info.size,
			etag: referenceEtag(absolute, info.size, info.mtimeMs),
			version: randomName(),
			uploaded: Date.now(),
			http_metadata: JSON.stringify(opts.contentType ? { contentType: opts.contentType } : {}),
			custom_metadata: "{}",
			ref_mtime: info.mtimeMs,
		};
		const displaced = this.transaction(() => this.commitObject(row));
		if (displaced) await unlink(displaced).catch(() => undefined);
		return this.location(row);
	}

	createMultipart(
		key: string,
		opts: { contentType?: string; customMetadata?: Record<string, string> } = {},
	): string {
		return this.createUpload(
			key,
			opts.contentType ? { contentType: opts.contentType } : {},
			opts.customMetadata,
		);
	}

	private createUpload(
		key: string,
		httpMetadata: Record<string, string>,
		customMetadata: Record<string, string> | undefined,
	): string {
		validateKey(key);
		const uploadId = randomBytes(32).toString("base64url");
		this.db
			.prepare(
				"INSERT INTO uploads (upload_id, key, http_metadata, custom_metadata, created) VALUES (?, ?, ?, ?, ?)",
			)
			.run(
				uploadId,
				key,
				JSON.stringify(httpMetadata),
				JSON.stringify(normalizeCustomMetadata(customMetadata)),
				Date.now(),
			);
		return uploadId;
	}

	multipartKey(uploadId: string): string | null {
		return this.uploadRow(uploadId)?.key ?? null;
	}

	/**
	 * Uploads one part. `checksums` (hex) are verified like S3's Content-MD5 / x-amz-content-sha256: on a
	 * mismatch nothing is stored and a BadDigest error is thrown.
	 */
	async uploadPart(
		uploadId: string,
		partNumber: number,
		body: Exclude<R2PutValue, null | Blob>,
		checksums: { md5?: string; sha256?: string } = {},
	): Promise<{ partNumber: number; etag: string; size: number }> {
		validatePartNumber(partNumber);
		const upload = this.requireUpload(uploadId);
		if (upload.linked_path !== null) {
			throw new R2StoreError("InvalidArgument", "This upload is linked to a local file; it takes no parts.");
		}
		const algorithms = ["md5", ...(checksums.sha256 ? ["sha256"] : [])];
		const written = await this.writeBody(body, algorithms);
		const md5 = written.digests.get("md5") as Buffer;
		try {
			for (const [name, expected] of Object.entries(checksums)) {
				if (!expected) continue;
				const actual = written.digests.get(name) as Buffer;
				if (!actual.equals(digestBytes(expected, DIGESTS[name]?.label ?? name))) {
					throw new R2StoreError(
						"BadDigest",
						`The ${DIGESTS[name]?.label ?? name} checksum you specified did not match what we received. (10037)`,
					);
				}
			}
			const uploadDir = join(this.multipartDir, uploadId);
			mkdirSync(uploadDir, { recursive: true });
			const file = `${partNumber}.${randomName()}`;
			await rename(written.tmp, join(uploadDir, file));
			const etag = md5.toString("hex");
			// The upload may have been aborted or completed while the body streamed.
			const displaced = this.transaction(() => {
				if (!this.uploadRow(uploadId)) return join(uploadDir, file);
				const old = this.db
					.prepare("SELECT file FROM parts WHERE upload_id = ? AND part_number = ?")
					.get(uploadId, partNumber) as { file: string } | undefined;
				this.db
					.prepare(
						`INSERT INTO parts (upload_id, part_number, file, etag, size, uploaded) VALUES (?, ?, ?, ?, ?, ?)
						ON CONFLICT (upload_id, part_number) DO UPDATE SET file = excluded.file, etag = excluded.etag,
							size = excluded.size, uploaded = excluded.uploaded`,
					)
					.run(uploadId, partNumber, file, etag, written.size, Date.now());
				return old ? join(uploadDir, old.file) : null;
			});
			if (displaced === join(uploadDir, file)) {
				await unlink(displaced).catch(() => undefined);
				throw new R2StoreError("NoSuchUpload", "The specified multipart upload does not exist.");
			}
			if (displaced) await unlink(displaced).catch(() => undefined);
			return { partNumber, etag, size: written.size };
		} finally {
			await unlink(written.tmp).catch(() => undefined);
		}
	}

	listParts(uploadId: string): { partNumber: number; etag: string; size: number; lastModified: Date }[] {
		const upload = this.requireUpload(uploadId);
		if (upload.linked_path !== null) {
			const lastModified = new Date(upload.created);
			return linkedParts(upload).map((p) => ({ ...p, lastModified }));
		}
		const rows = this.db
			.prepare("SELECT * FROM parts WHERE upload_id = ? ORDER BY part_number")
			.all(uploadId) as PartRow[];
		return rows.map((r) => ({
			partNumber: r.part_number,
			etag: r.etag,
			size: r.size,
			lastModified: new Date(r.uploaded),
		}));
	}

	linkMultipart(uploadId: string, file: LinkedFile): void {
		this.requireUpload(uploadId);
		if (!Number.isInteger(file.sizeBytes) || file.sizeBytes < 0) {
			throw new R2StoreError("InvalidArgument", "sizeBytes must be a non-negative integer.");
		}
		if (!Number.isInteger(file.partSizeBytes) || file.partSizeBytes < 1) {
			throw new R2StoreError("InvalidArgument", "partSizeBytes must be a positive integer.");
		}
		this.db
			.prepare(
				"UPDATE uploads SET linked_path = ?, linked_size = ?, linked_part_size = ? WHERE upload_id = ?",
			)
			.run(resolve(file.path), file.sizeBytes, file.partSizeBytes, uploadId);
	}

	async completeMultipart(
		uploadId: string,
		parts: { partNumber: number; etag: string }[],
	): Promise<ObjectLocation> {
		return this.location(await this.complete(uploadId, parts));
	}

	private async complete(
		uploadId: string,
		parts: { partNumber: number; etag: string }[],
		key?: string,
	): Promise<ObjectRow> {
		const upload = this.requireUpload(uploadId, key);
		if (parts.length === 0) throw new R2StoreError("InvalidPart", "Complete needs at least one part.");
		for (let i = 0; i < parts.length; i++) {
			const part = parts[i] as { partNumber: number; etag: string };
			validatePartNumber(part.partNumber);
			if (i > 0 && part.partNumber <= (parts[i - 1] as { partNumber: number }).partNumber) {
				throw new R2StoreError("InvalidPartOrder", "Parts must be listed in ascending part number order.");
			}
		}
		if (upload.linked_path !== null) return await this.completeLinked(upload, parts);

		const stored = new Map(
			(this.db.prepare("SELECT * FROM parts WHERE upload_id = ?").all(uploadId) as PartRow[]).map((r) => [
				r.part_number,
				r,
			]),
		);
		const chosen: PartRow[] = parts.map((part) => {
			const row = stored.get(part.partNumber);
			if (!row || row.etag !== bareEtag(part.etag)) {
				throw new R2StoreError(
					"InvalidPart",
					`Part ${part.partNumber} was not uploaded or its ETag doesn't match.`,
				);
			}
			return row;
		});

		const uploadDir = join(this.multipartDir, uploadId);
		const tmp = join(this.tmpDir, randomName());
		const handle = await open(tmp, "wx");
		const out = handle.createWriteStream();
		try {
			for (const row of chosen) {
				await pipeline(createReadStream(join(uploadDir, row.file)), out, { end: false });
			}
			await new Promise<void>((done, fail) =>
				out.end((error?: Error | null) => (error ? fail(error) : done())),
			);
		} catch (error) {
			out.destroy();
			await handle.close().catch(() => undefined);
			await unlink(tmp).catch(() => undefined);
			if (!this.uploadRow(uploadId)) {
				throw new R2StoreError("NoSuchUpload", "The specified multipart upload does not exist.");
			}
			throw error;
		}

		const md5s = Buffer.concat(chosen.map((r) => Buffer.from(r.etag, "hex")));
		const blob = randomName();
		const row: ObjectRow = {
			key: upload.key,
			path: blob,
			reference: 0,
			size: chosen.reduce((sum, r) => sum + r.size, 0),
			etag: `${createHash("md5").update(md5s).digest("hex")}-${chosen.length}`,
			version: randomName(),
			uploaded: Date.now(),
			http_metadata: upload.http_metadata,
			custom_metadata: upload.custom_metadata,
			ref_mtime: null,
		};
		await rename(tmp, join(this.blobsDir, blob));
		const displaced = this.transaction(() => {
			if (!this.uploadRow(uploadId)) return undefined;
			this.deleteUploadRows(uploadId);
			return this.commitObject(row);
		});
		if (displaced === undefined) {
			await unlink(join(this.blobsDir, blob)).catch(() => undefined);
			throw new R2StoreError("NoSuchUpload", "The specified multipart upload does not exist.");
		}
		if (displaced) await unlink(displaced).catch(() => undefined);
		await rm(uploadDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
		return row;
	}

	private async completeLinked(
		upload: UploadRow,
		parts: { partNumber: number; etag: string }[],
	): Promise<ObjectRow> {
		const expected = linkedParts(upload);
		const complete =
			parts.length === expected.length &&
			parts.every(
				(p, i) => p.partNumber === expected[i]?.partNumber && bareEtag(p.etag) === expected[i]?.etag,
			);
		if (!complete) {
			throw new R2StoreError(
				"InvalidPart",
				"A linked upload completes with exactly the parts listParts reports.",
			);
		}
		const path = upload.linked_path as string;
		const info = await stat(path);
		if (!info.isFile() || info.size !== upload.linked_size) {
			throw new R2StoreError("InvalidPart", `${path} is no longer ${upload.linked_size} bytes.`);
		}
		const row: ObjectRow = {
			key: upload.key,
			path,
			reference: 1,
			size: info.size,
			etag: referenceEtag(path, info.size, info.mtimeMs),
			version: randomName(),
			uploaded: Date.now(),
			http_metadata: upload.http_metadata,
			custom_metadata: upload.custom_metadata,
			ref_mtime: info.mtimeMs,
		};
		const displaced = this.transaction(() => {
			if (!this.uploadRow(upload.upload_id)) return undefined;
			this.deleteUploadRows(upload.upload_id);
			return this.commitObject(row);
		});
		if (displaced === undefined) {
			throw new R2StoreError("NoSuchUpload", "The specified multipart upload does not exist.");
		}
		if (displaced) await unlink(displaced).catch(() => undefined);
		return row;
	}

	private deleteUploadRows(uploadId: string): void {
		this.db.prepare("DELETE FROM parts WHERE upload_id = ?").run(uploadId);
		this.db.prepare("DELETE FROM uploads WHERE upload_id = ?").run(uploadId);
	}

	abortMultipart(uploadId: string): void {
		this.abortUpload(uploadId);
	}

	private abortUpload(uploadId: string, key?: string): void {
		this.requireUpload(uploadId, key);
		this.transaction(() => this.deleteUploadRows(uploadId));
		rm(join(this.multipartDir, uploadId), { recursive: true, force: true, maxRetries: 3 }).catch(
			() => undefined,
		);
	}

	// -------------------------------------------------------------------------
	// The R2Bucket binding

	private r2Object(row: ObjectRow, range?: { offset: number; length: number }): R2ObjectShim {
		const httpMetadata = parseHttpMetadata(row.http_metadata);
		const object: R2ObjectShim = {
			key: row.key,
			version: row.version,
			size: row.size,
			etag: row.etag,
			httpEtag: `"${row.etag}"`,
			uploaded: new Date(row.uploaded),
			httpMetadata,
			customMetadata: JSON.parse(row.custom_metadata) as Record<string, string>,
			checksums: {},
			storageClass: "Standard",
			writeHttpMetadata(headers: Headers) {
				for (const [field, header] of HTTP_HEADERS) {
					const value = httpMetadata[field];
					if (typeof value === "string") headers.set(header, value);
				}
				if (httpMetadata.cacheExpiry) headers.set("expires", httpMetadata.cacheExpiry.toUTCString());
			},
		};
		if (range) (object as { range?: { offset: number; length: number } }).range = range;
		return object;
	}

	private r2ObjectBody(
		row: ObjectRow,
		range: { offset: number; length: number } | undefined,
	): R2ObjectBodyShim {
		const base = this.r2Object(row, range);
		const body = fileRangeStream(this.absolutePath(row), range?.offset ?? 0, range?.length ?? row.size);
		let used = false;
		const contentType = base.httpMetadata.contentType ?? "";
		const consume = async (): Promise<ArrayBuffer> => {
			if (used || body.locked) throw new TypeError("The object body has already been used.");
			used = true;
			return await new Response(body).arrayBuffer();
		};
		const object = Object.assign(base, {
			body,
			bodyUsed: false,
			arrayBuffer: consume,
			text: async () => new TextDecoder().decode(await consume()),
			json: async <T>() => JSON.parse(new TextDecoder().decode(await consume())) as T,
			blob: async () => new Blob([await consume()], { type: contentType }),
		});
		Object.defineProperty(object, "bodyUsed", { enumerable: true, get: () => used || body.locked });
		return object;
	}

	private async put(
		key: string,
		value: R2PutValue,
		options: R2PutOptions = {},
	): Promise<R2ObjectShim | null> {
		validateKey(key);
		const condition =
			options.onlyIf instanceof Headers ? conditionFromHeaders(options.onlyIf) : (options.onlyIf ?? null);
		if (condition) {
			const current = await this.liveRow(key);
			if (!conditionPasses(condition, current)) return null;
		}
		const checks = Object.keys(DIGESTS).filter((name) => options[name as keyof R2PutOptions] !== undefined);
		const expected = new Map(
			checks.map((name) => [
				name,
				digestBytes(options[name as keyof R2PutOptions] as Digest, DIGESTS[name]?.label ?? name),
			]),
		);
		const algorithms = [...new Set(["md5", ...checks.map((name) => DIGESTS[name]?.algorithm as string)])];
		const written = await this.writeBody(value, algorithms);
		try {
			for (const name of checks) {
				const actual = written.digests.get(DIGESTS[name]?.algorithm as string) as Buffer;
				const wanted = expected.get(name) as Buffer;
				if (!actual.equals(wanted)) {
					const label = DIGESTS[name]?.label ?? name;
					throw new R2StoreError(
						"BadDigest",
						`put: The ${label} checksum you specified did not match what we received. You provided a ${label} ` +
							`checksum with value: ${wanted.toString("hex")} Actual ${label} was: ${actual.toString("hex")} (10037)`,
					);
				}
			}
			const blob = randomName();
			await rename(written.tmp, join(this.blobsDir, blob));
			const row: ObjectRow = {
				key,
				path: blob,
				reference: 0,
				size: written.size,
				etag: (written.digests.get("md5") as Buffer).toString("hex"),
				version: randomName(),
				uploaded: Date.now(),
				http_metadata: JSON.stringify(normalizeHttpMetadata(options.httpMetadata)),
				custom_metadata: JSON.stringify(normalizeCustomMetadata(options.customMetadata)),
				ref_mtime: null,
			};
			const displaced = this.transaction(() => this.commitObject(row));
			if (displaced) await unlink(displaced).catch(() => undefined);
			return this.r2Object(row);
		} finally {
			await unlink(written.tmp).catch(() => undefined);
		}
	}

	private async get(
		key: string,
		options: R2GetOptions = {},
	): Promise<R2ObjectBodyShim | R2ObjectShim | null> {
		validateKey(key);
		const row = await this.liveRow(key);
		if (!row) return null;
		if (options.onlyIf) {
			const condition =
				options.onlyIf instanceof Headers ? conditionFromHeaders(options.onlyIf) : options.onlyIf;
			if (!conditionPasses(condition, row)) return this.r2Object(row);
		}
		let range: { offset: number; length: number } | undefined;
		if (options.range instanceof Headers) {
			range = parseRangeHeader(options.range.get("range"), row.size) ?? undefined;
		} else if (options.range) {
			range = resolveRange(options.range, row.size);
		}
		return this.r2ObjectBody(row, range);
	}

	private async delete(keys: string | string[]): Promise<void> {
		const list = Array.isArray(keys) ? keys : [keys];
		if (list.length > 1000) throw new R2StoreError("InvalidArgument", "delete takes at most 1000 keys.");
		const displaced = this.transaction(() => {
			const blobs: string[] = [];
			for (const key of list) {
				const row = this.objectRow(key);
				if (!row) continue;
				this.db.prepare("DELETE FROM objects WHERE key = ?").run(key);
				if (!row.reference) blobs.push(join(this.blobsDir, row.path));
			}
			return blobs;
		});
		await Promise.all(displaced.map((path) => unlink(path).catch(() => undefined)));
	}

	private list(options: R2ListOptions = {}): R2ObjectsShim {
		const prefix = options.prefix ?? "";
		const delimiter = options.delimiter || undefined;
		const limit = Math.max(1, Math.min(1000, Math.floor(options.limit ?? 1000)));
		const include = new Set(options.include ?? []);

		// Keys sort by UTF-8 bytes (SQLite's BINARY collation), as R2 lists them; keys under `prefix` are one
		// contiguous run starting at `prefix`.
		let from = prefix;
		let inclusive = true;
		let skipPrefix: string | undefined;
		let after: string | undefined;
		if (options.cursor) {
			const position = decodeCursor(options.cursor);
			skipPrefix = position.prefix;
			after = position.prefix !== undefined ? position.prefix + HIGH : position.key;
		} else if (options.startAfter) {
			after = options.startAfter;
		}
		if (after !== undefined && Buffer.compare(Buffer.from(after), Buffer.from(prefix)) >= 0) {
			from = after;
			inclusive = false;
		}
		const batch = this.db.prepare(
			"SELECT * FROM objects WHERE key > ? AND key >= ? ORDER BY key LIMIT 1000",
		) as unknown as { all(after: string, from: string): ObjectRow[] };

		const objects: R2ObjectShim[] = [];
		const delimitedPrefixes: string[] = [];
		let last: { key: string; prefix?: string } | null = null;
		let truncated = false;

		outer: for (;;) {
			const rows = inclusive ? batch.all("", from) : batch.all(from, "");
			if (rows.length === 0) break;
			for (const row of rows) {
				from = row.key;
				inclusive = false;
				if (!row.key.startsWith(prefix)) break outer;
				if (skipPrefix !== undefined && row.key.startsWith(skipPrefix)) continue;
				let commonPrefix: string | undefined;
				if (delimiter) {
					const at = row.key.indexOf(delimiter, prefix.length);
					if (at !== -1) commonPrefix = row.key.slice(0, at + delimiter.length);
				}
				if (objects.length + delimitedPrefixes.length >= limit) {
					truncated = true;
					break outer;
				}
				if (commonPrefix !== undefined) {
					delimitedPrefixes.push(commonPrefix);
					last = { key: row.key, prefix: commonPrefix };
					skipPrefix = commonPrefix;
					// Jump past every key under this prefix instead of reading them.
					from = commonPrefix + HIGH;
					continue outer;
				}
				const object = this.r2Object(row);
				if (!include.has("httpMetadata")) (object as { httpMetadata: R2HttpMetadata }).httpMetadata = {};
				if (!include.has("customMetadata")) {
					(object as { customMetadata: Record<string, string> }).customMetadata = {};
				}
				objects.push(object);
				last = { key: row.key };
			}
			if (rows.length < 1000) break;
		}
		const result: R2ObjectsShim = { objects, truncated, delimitedPrefixes };
		if (truncated && last) result.cursor = encodeCursor(last);
		return result;
	}

	private multipartUpload(key: string, uploadId: string): R2MultipartUploadShim {
		return {
			key,
			uploadId,
			uploadPart: async (partNumber, value) => {
				this.requireUpload(uploadId, key);
				const body = value instanceof Blob ? value.stream() : value;
				const part = await this.uploadPart(uploadId, partNumber, body);
				return { partNumber: part.partNumber, etag: part.etag };
			},
			abort: async () => {
				this.abortUpload(uploadId, key);
			},
			complete: async (uploadedParts) => this.r2Object(await this.complete(uploadId, uploadedParts, key)),
		};
	}

	private createBinding(): R2BucketShim {
		return {
			head: async (key) => {
				validateKey(key);
				const row = await this.liveRow(key);
				return row ? this.r2Object(row) : null;
			},
			get: (key, options) => this.get(key, options),
			put: (key, value, options) => this.put(key, value, options),
			delete: (keys) => this.delete(keys),
			list: async (options) => this.list(options),
			createMultipartUpload: async (key, options = {}) => {
				const uploadId = this.createUpload(
					key,
					normalizeHttpMetadata(options.httpMetadata),
					options.customMetadata,
				);
				return this.multipartUpload(key, uploadId);
			},
			resumeMultipartUpload: (key, uploadId) => this.multipartUpload(key, uploadId),
		};
	}
}
