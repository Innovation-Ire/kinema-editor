import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { Client, Pool } from "../db/pool.ts";
import { HostError } from "../db/repository.ts";
import type { MediaService } from "../media/service.ts";
import type { DownloadSink, DriveCatalogEntry } from "./drive.ts";

/** The media service's approved import roots must contain this dedicated private staging directory. */
export class PostgresDownloadSink<Context> implements DownloadSink {
	private client?: Client;
	private source?: DriveCatalogEntry;
	private path?: string;
	constructor(
		private readonly options: {
			pool: Pool;
			media: MediaService<Context>;
			importer?: MediaService<Context>;
			context: Context;
			directory: string;
			contentType: string;
			maxCacheBytes: number;
			authorize(): Promise<void>;
		},
	) {}
	async begin(entry: DriveCatalogEntry) {
		if (this.client) throw new Error("Transfer already acquired");
		await this.options.authorize();
		await mkdir(this.options.directory, { recursive: true, mode: 0o700 });
		const directory = await lstat(this.options.directory);
		if (
			!directory.isDirectory() ||
			directory.isSymbolicLink() ||
			directory.mode & 0o077 ||
			directory.uid !== process.getuid?.() ||
			(await realpath(this.options.directory)) !== resolve(this.options.directory)
		)
			throw new Error("Drive staging must be a private owned directory without symlinks");
		const client = await this.options.pool.connect();
		this.client = client;
		this.source = entry;
		// A session lock spans network/filesystem work, without a long database transaction.
		await client.query("SELECT pg_advisory_lock(hashtextextended($1,0))", [`drive-cache:${entry.projectId}`]);
		const existing = (
			await client.query(
				"SELECT * FROM host_drive_downloads WHERE connection_id=$1 AND file_id=$2 AND version=$3",
				[entry.connectionId, entry.fileId, entry.version],
			)
		).rows[0];
		if (existing) {
			this.path = String(existing.temporary_path);
			if (dirname(resolve(this.path)) !== resolve(this.options.directory))
				throw new Error("Transfer path escaped staging");
			if (existing.media_id)
				return { offset: entry.bytes, version: entry.version, localMediaId: String(existing.media_id) };
			const handle = await open(this.path, constants.O_RDWR | constants.O_NOFOLLOW);
			try {
				const offset = Number(existing.received_bytes);
				if ((await handle.stat()).size < offset) throw new Error("Committed download bytes are missing");
				await handle.truncate(offset);
				return { offset, version: entry.version };
			} finally {
				await handle.close();
			}
		}
		const used = (
			await client.query(
				`SELECT COALESCE((SELECT SUM(size_bytes) FROM host_media WHERE project_id=$1 AND kind='original'),0)+COALESCE((SELECT SUM(c.size_bytes) FROM host_drive_downloads d JOIN host_drive_catalog c USING(connection_id,file_id,version) WHERE d.project_id=$1 AND d.media_id IS NULL),0) AS bytes`,
				[entry.projectId],
			)
		).rows[0];
		if (BigInt(String(used?.bytes ?? 0)) + BigInt(entry.bytes) > BigInt(this.options.maxCacheBytes))
			throw new HostError("storage_limit", "Drive cache limit exhausted", 409);
		const extension = entry.name.match(/\.[a-zA-Z0-9]{1,8}$/)?.[0];
		if (!extension) throw new Error("Unsupported source filename");
		this.path = join(this.options.directory, `${randomUUID()}${extension}`);
		const handle = await open(this.path, "wx", 0o600);
		await handle.close();
		await client.query(
			"INSERT INTO host_drive_downloads(id,connection_id,file_id,version,project_id,temporary_path,state) VALUES($1,$2,$3,$4,$5,$6,'downloading')",
			[randomUUID(), entry.connectionId, entry.fileId, entry.version, entry.projectId, this.path],
		);
		return { offset: 0, version: entry.version };
	}
	async append(bytes: Uint8Array, expectedOffset: number) {
		await this.options.authorize();
		if (!this.client || !this.path || !this.source) throw new Error("Transfer lease missing");
		const handle = await open(this.path, constants.O_RDWR | constants.O_NOFOLLOW);
		try {
			if ((await handle.stat()).size !== expectedOffset) throw new Error("Transfer offset mismatch");
			let written = 0;
			while (written < bytes.length) {
				const result = await handle.write(bytes, written, bytes.length - written, expectedOffset + written);
				if (!result.bytesWritten) throw new Error("Transfer write stalled");
				written += result.bytesWritten;
			}
			await handle.sync();
			const result = await this.client.query(
				"UPDATE host_drive_downloads SET received_bytes=$4 WHERE connection_id=$1 AND file_id=$2 AND version=$3 AND received_bytes=$5",
				[
					this.source.connectionId,
					this.source.fileId,
					this.source.version,
					expectedOffset + bytes.length,
					expectedOffset,
				],
			);
			if (result.rowCount !== 1) throw new Error("Transfer offset changed");
		} finally {
			await handle.close();
		}
	}
	async verifyAndPromote(entry: DriveCatalogEntry, signal: AbortSignal) {
		await this.options.authorize();
		signal.throwIfAborted();
		if (!this.client || !this.path) throw new Error("Transfer lease missing");
		const row = (
			await this.client.query(
				"SELECT media_id FROM host_drive_downloads WHERE connection_id=$1 AND file_id=$2 AND version=$3",
				[entry.connectionId, entry.fileId, entry.version],
			)
		).rows[0];
		if (row?.media_id) {
			const media = await this.options.media.resolve(
				this.options.context,
				entry.projectId,
				String(row.media_id),
			);
			return { mediaId: media.id, sha256: media.fingerprint };
		}
		const file = await open(this.path, constants.O_RDONLY | constants.O_NOFOLLOW);
		const sha = createHash("sha256");
		const md5 = createHash("md5");
		try {
			if ((await file.stat()).size !== entry.bytes) throw new Error("Transfer size mismatch");
			for await (const chunk of file.createReadStream({ autoClose: false })) {
				signal.throwIfAborted();
				sha.update(chunk);
				md5.update(chunk);
			}
		} finally {
			await file.close();
		}
		const checksum = sha.digest("hex");
		const legacy = md5.digest("hex");
		if ((entry.sha256 && entry.sha256 !== checksum) || (entry.md5 && entry.md5 !== legacy))
			throw new Error("Drive checksum mismatch");
		const media = await (this.options.importer ?? this.options.media).importFile(
			this.options.context,
			entry.projectId,
			this.path,
			this.options.contentType,
			signal,
		);
		if (media.fingerprint !== checksum) throw new Error("Imported bytes changed");
		await this.options.authorize();
		await this.client.query("BEGIN");
		try {
			await this.client.query(
				"UPDATE host_drive_catalog SET media_id=$4,download_state='verified' WHERE connection_id=$1 AND file_id=$2 AND version=$3",
				[entry.connectionId, entry.fileId, entry.version, media.id],
			);
			await this.client.query(
				"UPDATE host_drive_downloads SET media_id=$4,state='verified' WHERE connection_id=$1 AND file_id=$2 AND version=$3",
				[entry.connectionId, entry.fileId, entry.version, media.id],
			);
			await this.client.query("COMMIT");
		} catch (error) {
			await this.client.query("ROLLBACK");
			throw error;
		}
		await unlink(this.path).catch(() => {});
		return { mediaId: media.id, sha256: media.fingerprint };
	}
	async release() {
		if (!this.client) return;
		try {
			if (this.source)
				await this.client.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", [
					`drive-cache:${this.source.projectId}`,
				]);
		} finally {
			this.client.release();
			this.client = undefined;
		}
	}
}
