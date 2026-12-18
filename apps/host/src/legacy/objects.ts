import { createHash, randomUUID } from "node:crypto";
import { open, unlink, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { transaction, type Pool, type Queryable, type Row } from "../db/pool.ts";
import { HostError } from "../db/repository.ts";
import { privateDirectory, openContained, writeAll, fingerprint } from "../media/files.ts";
import { serveFile } from "../media/service.ts";

/** Disk bytes with PostgreSQL-only metadata. Immutable blobs make replacement crash-safe. */
export class PostgresObjectStore {
	readonly pool: Pool;
	readonly root: string;
	constructor(pool: Pool, root: string) {
		this.pool = pool;
		this.root = root;
	}
	async initialize() {
		await privateDirectory(this.root);
	}
	private path(id: string) {
		if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid internal blob id");
		return join(this.root, id);
	}
	private async write(body: ReadableStream<Uint8Array>, size: number) {
		if (!Number.isSafeInteger(size) || size < 1)
			throw new HostError("invalid_size", "Invalid object size", 400);
		const id = randomUUID();
		const file = await open(this.path(id), "wx", 0o600);
		const hash = createHash("sha256");
		let count = 0;
		const reader = body.getReader();
		try {
			for (;;) {
				const part = await reader.read();
				if (part.done) break;
				count += part.value.length;
				if (count > size) throw new HostError("invalid_size", "Upload exceeds declared size", 400);
				await writeAll(file, part.value, count - part.value.length);
				hash.update(part.value);
			}
			if (count !== size)
				throw new HostError("incomplete_upload", "Upload size does not match declaration", 400);
			await file.sync();
			return { id, size, sha256: hash.digest("hex") };
		} catch (error) {
			await reader.cancel().catch(() => {});
			await unlink(this.path(id)).catch(() => {});
			throw error;
		} finally {
			reader.releaseLock();
			await file.close();
		}
	}
	async start(key: string, size: number, partSize: number, contentType: string, db: Queryable = this.pool) {
		if (
			!key ||
			key.length > 1024 ||
			!Number.isSafeInteger(size) ||
			size < 1 ||
			!Number.isSafeInteger(partSize) ||
			partSize < 1 ||
			Math.ceil(size / partSize) > 10000
		)
			throw new HostError("invalid_upload", "Invalid multipart declaration", 400);
		const id = randomUUID();
		await db.query(
			"INSERT INTO host_legacy_uploads(id,key,size_bytes,part_size,content_type) VALUES($1,$2,$3,$4,$5)",
			[id, key, size, partSize, contentType],
		);
		return id;
	}
	async part(id: string, number: number, body: ReadableStream<Uint8Array>, expectedHash?: string) {
		return transaction(this.pool, async (db) => {
			await db.query("SELECT pg_advisory_xact_lock_shared(1381191255)");
			const row = (
				await db.query("SELECT * FROM host_legacy_uploads WHERE id=$1 AND state='uploading' FOR UPDATE", [id])
			).rows[0];
			if (!row) throw new HostError("not_found", "Upload not active", 404);
			const total = Number(row.size_bytes),
				partSize = Number(row.part_size),
				parts = Math.ceil(total / partSize);
			if (!Number.isInteger(number) || number < 1 || number > parts)
				throw new HostError("invalid_part", "Invalid part number", 400);
			const blob = await this.write(body, number === parts ? total - (parts - 1) * partSize : partSize);
			if (expectedHash && blob.sha256 !== expectedHash) {
				await unlink(this.path(blob.id));
				throw new HostError("checksum_mismatch", "Part checksum mismatch", 400);
			}
			await db.query(
				`INSERT INTO host_legacy_parts(upload_id,number,blob_id,size_bytes,sha256) VALUES($1,$2,$3,$4,$5) ON CONFLICT(upload_id,number) DO UPDATE SET blob_id=excluded.blob_id,size_bytes=excluded.size_bytes,sha256=excluded.sha256`,
				[id, number, blob.id, blob.size, blob.sha256],
			);
			return blob.sha256;
		});
	}
	async complete(
		id: string,
		parts: readonly { partNumber: number; etag: string }[],
		validate?: (header: Buffer) => void,
		db?: Queryable,
	) {
		const work = async (db: Queryable) => {
			await db.query("SELECT pg_advisory_xact_lock_shared(1381191255)");
			const row = (await db.query("SELECT * FROM host_legacy_uploads WHERE id=$1 FOR UPDATE", [id])).rows[0];
			if (!row || row.state === "aborted") throw new HostError("not_found", "Upload not active", 404);
			if (row.state === "complete") {
				const object = await this.head(String(row.key), db);
				if (!object) throw new HostError("not_found", "Completed object was deleted", 404);
				return object;
			}
			const stored = (
				await db.query("SELECT * FROM host_legacy_parts WHERE upload_id=$1 ORDER BY number", [id])
			).rows;
			const expected = Math.ceil(Number(row.size_bytes) / Number(row.part_size));
			const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
			if (
				stored.length !== expected ||
				sorted.length !== expected ||
				stored.some(
					(p, i) =>
						Number(p.number) !== i + 1 ||
						sorted[i]?.partNumber !== i + 1 ||
						sorted[i]?.etag.replaceAll('"', "") !== p.sha256,
				)
			)
				throw new HostError("incomplete_upload", "All parts and matching ETags are required", 400);
			const blobId = randomUUID();
			const target = await open(this.path(blobId), "wx", 0o600);
			const hash = createHash("sha256");
			let offset = 0;
			let header = Buffer.alloc(0);
			try {
				for (const part of stored) {
					const source = await openContained(this.path(String(part.blob_id)), [this.root]);
					try {
						if ((await fingerprint(source)) !== part.sha256)
							throw new HostError("checksum_mismatch", "Stored part changed", 409);
						const buffer = Buffer.alloc(1024 * 1024);
						let pos = 0;
						for (;;) {
							const { bytesRead } = await source.read(buffer, 0, buffer.length, pos);
							if (!bytesRead) break;
							const chunk = buffer.subarray(0, bytesRead);
							if (header.length < 32) header = Buffer.concat([header, chunk.subarray(0, 32 - header.length)]);
							hash.update(chunk);
							await writeAll(target, chunk, offset);
							pos += bytesRead;
							offset += bytesRead;
						}
					} finally {
						await source.close();
					}
				}
				if (offset !== Number(row.size_bytes))
					throw new HostError("incomplete_upload", "Assembled size mismatch", 409);
				validate?.(header);
				await target.sync();
				const sha256 = hash.digest("hex");
				await db.query(
					`INSERT INTO host_legacy_objects(key,blob_id,size_bytes,sha256,content_type) VALUES($1,$2,$3,$4,$5) ON CONFLICT(key) DO UPDATE SET blob_id=excluded.blob_id,size_bytes=excluded.size_bytes,sha256=excluded.sha256,content_type=excluded.content_type`,
					[row.key, blobId, offset, sha256, row.content_type],
				);
				await db.query("UPDATE host_legacy_uploads SET state='complete',sha256=$2 WHERE id=$1", [id, sha256]);
				return (await this.head(String(row.key), db))!;
			} catch (error) {
				await unlink(this.path(blobId)).catch(() => {});
				throw error;
			} finally {
				await target.close();
			}
		};
		return db ? work(db) : transaction(this.pool, work);
	}
	async collectGarbage() {
		return transaction(this.pool, async (db) => {
			await db.query("SELECT pg_advisory_xact_lock(1381191255)");
			await db.query(
				"UPDATE host_legacy_uploads SET state='aborted' WHERE state='uploading' AND created_at<clock_timestamp()-interval '1 day'",
			);
			await db.query(
				"DELETE FROM host_legacy_parts WHERE upload_id IN (SELECT id FROM host_legacy_uploads WHERE state<>'uploading')",
			);
			await db.query("DELETE FROM host_legacy_upload_grants WHERE expires_at<$1", [Date.now()]);
			const retained = new Set(
				(
					await db.query(
						"SELECT blob_id FROM host_legacy_objects UNION SELECT blob_id FROM host_legacy_parts",
					)
				).rows.map((r) => String(r.blob_id)),
			);
			let removed = 0;
			for (const id of await readdir(this.root)) {
				if (!/^[a-f0-9-]{36}$/.test(id) || retained.has(id)) continue;
				if (Date.now() - (await stat(this.path(id))).mtimeMs < 3600000) continue;
				await unlink(this.path(id));
				removed++;
			}
			return removed;
		});
	}

	async status(id: string) {
		const upload = (
			await this.pool.query(
				"SELECT id,key,size_bytes,part_size,content_type,state,sha256 FROM host_legacy_uploads WHERE id=$1",
				[id],
			)
		).rows[0];
		if (!upload) throw new HostError("not_found", "Upload not found", 404);
		const parts = (
			await this.pool.query(
				"SELECT number,size_bytes,sha256 FROM host_legacy_parts WHERE upload_id=$1 ORDER BY number",
				[id],
			)
		).rows;
		return {
			upload,
			parts: parts.map((p) => ({
				partNumber: Number(p.number),
				sizeBytes: Number(p.size_bytes),
				etag: String(p.sha256),
			})),
		};
	}
	async list(prefix = "", after = "", limit = 100) {
		if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
			throw new HostError("invalid_limit", "Use a limit from 1 to 1000", 400);
		const rows = (
			await this.pool.query(
				"SELECT key,size_bytes,sha256,content_type,metadata,created_at FROM host_legacy_objects WHERE starts_with(key,$1) AND key>$2 ORDER BY key LIMIT $3",
				[prefix, after, limit + 1],
			)
		).rows;
		return {
			objects: rows.slice(0, limit),
			nextCursor: rows.length > limit ? String(rows[limit - 1]!.key) : null,
		};
	}

	async head(key: string, db: Queryable = this.pool): Promise<Row | undefined> {
		return (await db.query("SELECT * FROM host_legacy_objects WHERE key=$1", [key])).rows[0];
	}
	async abort(id: string, db: Queryable = this.pool) {
		await db.query("UPDATE host_legacy_uploads SET state='aborted' WHERE id=$1 AND state='uploading'", [id]);
	}
	async delete(key: string, db: Queryable = this.pool) {
		await db.query("DELETE FROM host_legacy_objects WHERE key=$1", [key]);
		await db.query("UPDATE host_legacy_uploads SET state='aborted' WHERE key=$1", [key]);
	}
	async serve(key: string, request: Request, filename?: string) {
		const row = await this.head(key);
		if (!row) throw new HostError("not_found", "Object not found", 404);
		const handle = await openContained(this.path(String(row.blob_id)), [this.root]);
		if ((await fingerprint(handle)) !== row.sha256) {
			await handle.close();
			throw new HostError("checksum_mismatch", "Stored object changed", 409);
		}
		await handle.close();
		const response = await serveFile(request, this.path(String(row.blob_id)), String(row.content_type), [
			this.root,
		]);
		response.headers.set("ETag", `"${row.sha256}"`);
		response.headers.set("Content-Security-Policy", "sandbox");
		response.headers.set("X-Content-Type-Options", "nosniff");
		if (filename)
			response.headers.set(
				"Content-Disposition",
				`attachment; filename*=UTF-8\'\'${encodeURIComponent(filename)}`,
			);
		return response;
	}
}
