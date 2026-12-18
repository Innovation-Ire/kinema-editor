import { AsyncLocalStorage } from "node:async_hooks";
import { join } from "node:path";
import {
	MediaError,
	type MediaRecord,
	type MediaRepository,
	type TranscriptCue,
	type UploadRecord,
} from "./contracts.ts";
import { safeId } from "./files.ts";

export interface MediaDatabase {
	query<T extends Record<string, unknown> = Record<string, unknown>>(
		sql: string,
		values?: unknown[],
	): Promise<{ rows: T[]; rowCount: number | null }>;
	connect(): Promise<MediaDatabaseClient>;
}
export interface MediaDatabaseClient {
	query<T extends Record<string, unknown> = Record<string, unknown>>(
		sql: string,
		values?: unknown[],
	): Promise<{ rows: T[]; rowCount: number | null }>;
	release(): void;
}
/** Add to the host migration chain, or call initialize once before accepting uploads. */
export const MEDIA_UPLOAD_MIGRATION = `ALTER TABLE host_uploads ADD COLUMN IF NOT EXISTS expires_at timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '24 hours');`;

function count(value: unknown): number {
	const result = Number(value);
	if (!Number.isSafeInteger(result) || result < 0)
		throw new MediaError("invalid_metadata", "Invalid stored media byte count.");
	return result;
}
function record(row: Record<string, unknown>): MediaRecord {
	const metadata = row.metadata as Pick<MediaRecord, "descriptor" | "probe" | "contentType">;
	if (!metadata?.descriptor || !metadata.probe || !metadata.contentType)
		throw new MediaError("invalid_metadata", "Original metadata is incomplete.");
	return {
		id: String(row.id),
		projectId: String(row.project_id),
		filename: String(row.original_name),
		path: String(row.local_path),
		fingerprint: String(row.sha256),
		size: count(row.size_bytes),
		contentType: metadata.contentType,
		descriptor: { ...metadata.descriptor, id: String(row.id), fingerprint: String(row.sha256) },
		probe: metadata.probe,
	};
}
function upload(row: Record<string, unknown>): UploadRecord {
	return {
		id: String(row.id),
		projectId: String(row.project_id),
		userId: String(row.user_id),
		filename: String(row.original_name),
		contentType: String(row.content_type),
		size: count(row.expected_bytes),
		checksum: String(row.expected_sha256),
		offset: count(row.received_bytes),
		expiresAt: row.state === "cancelled" ? 0 : new Date(String(row.expires_at)).getTime(),
		mediaId: row.media_id ? String(row.media_id) : undefined,
	};
}

export class PostgresMediaRepository implements MediaRepository {
	private readonly transaction = new AsyncLocalStorage<MediaDatabaseClient>();
	private get db(): MediaDatabaseClient | MediaDatabase {
		return this.transaction.getStore() ?? this.pool;
	}
	constructor(
		readonly pool: MediaDatabase,
		private readonly storageRoot: string,
	) {}
	async initialize(): Promise<void> {
		await this.db.query(MEDIA_UPLOAD_MIGRATION);
	}
	async get(projectId: string, id: string): Promise<MediaRecord | null> {
		const row = (
			await this.db.query("SELECT * FROM host_media WHERE project_id=$1 AND id=$2 AND kind='original'", [
				projectId,
				id,
			])
		).rows[0];
		return row ? record(row) : null;
	}
	async list(projectId: string, limit = 100, afterId = ""): Promise<MediaRecord[]> {
		if (!Number.isInteger(limit) || limit < 1 || limit > 200)
			throw new MediaError("invalid_limit", "Invalid media page size.");
		const result = await this.db.query(
			"SELECT * FROM host_media WHERE project_id=$1 AND kind='original' AND id>$2 ORDER BY id LIMIT $3",
			[projectId, afterId, limit],
		);
		return result.rows.map(record);
	}
	async put(media: MediaRecord): Promise<MediaRecord> {
		// DO NOTHING avoids touching immutable identity or overwriting a verified relink on retries.
		const inserted = await this.db.query(
			`INSERT INTO host_media(id,project_id,kind,original_name,local_path,sha256,size_bytes,status,metadata)
		VALUES($1,$2,'original',$3,$4,$5,$6,'ready',$7::jsonb) ON CONFLICT(project_id,sha256,kind) DO NOTHING RETURNING *`,
			[
				media.id,
				media.projectId,
				media.filename,
				media.path,
				media.fingerprint,
				String(media.size),
				JSON.stringify({ descriptor: media.descriptor, probe: media.probe, contentType: media.contentType }),
			],
		);
		const row =
			inserted.rows[0] ??
			(
				await this.db.query(
					"SELECT * FROM host_media WHERE project_id=$1 AND sha256=$2 AND kind='original'",
					[media.projectId, media.fingerprint],
				)
			).rows[0];
		if (!row) throw new MediaError("media_conflict", "Original registration conflicted.");
		return record(row);
	}
	async relink(projectId: string, id: string, path: string): Promise<void> {
		const result = await this.db.query(
			"UPDATE host_media SET local_path=$3,status='ready' WHERE project_id=$1 AND id=$2 AND kind='original'",
			[projectId, id, path],
		);
		if (result.rowCount !== 1) throw new MediaError("not_found", "Original not found.");
	}
	async createUpload(value: UploadRecord): Promise<void> {
		if (!value.userId) throw new MediaError("unauthenticated", "Upload requires an authenticated owner.");
		await this.db.query(
			`INSERT INTO host_uploads(id,project_id,user_id,original_name,temporary_path,expected_bytes,received_bytes,expected_sha256,content_type,state,expires_at)
		VALUES($1,$2,$3,$4,$5,$6,0,$7,$8,'uploading',$9)`,
			[
				value.id,
				value.projectId,
				value.userId,
				value.filename,
				join(this.storageRoot, "uploads", `${safeId(value.id)}.part`),
				String(value.size),
				value.checksum,
				value.contentType,
				new Date(value.expiresAt),
			],
		);
	}
	async withUpload<T>(
		projectId: string,
		id: string,
		task: (value: UploadRecord, save: (next: UploadRecord) => Promise<void>) => Promise<T>,
	): Promise<T> {
		const db = await this.pool.connect();
		try {
			await db.query("BEGIN");
			const row = (
				await db.query("SELECT * FROM host_uploads WHERE project_id=$1 AND id=$2 FOR UPDATE", [projectId, id])
			).rows[0];
			if (!row) throw new MediaError("not_found", "Upload not found.");
			const original = upload(row);
			const result = await this.transaction.run(db, () =>
				task(original, async (next) => {
					if (
						next.id !== id ||
						next.projectId !== projectId ||
						next.userId !== original.userId ||
						next.size !== original.size ||
						next.checksum !== original.checksum ||
						next.filename !== original.filename ||
						next.contentType !== original.contentType
					)
						throw new MediaError("upload_identity", "Upload identity cannot change.");
					await db.query(
						`UPDATE host_uploads SET received_bytes=$3,media_id=$4,state=$5,expires_at=$6,updated_at=clock_timestamp()
				WHERE project_id=$1 AND id=$2`,
						[
							projectId,
							id,
							String(next.offset),
							next.mediaId ?? null,
							next.mediaId ? "ready" : next.expiresAt === 0 ? "cancelled" : "uploading",
							new Date(next.expiresAt),
						],
					);
				}),
			);
			await db.query("COMMIT");
			return result;
		} catch (error) {
			await db.query("ROLLBACK").catch(() => {});
			throw error;
		} finally {
			db.release();
		}
	}
	async transcript(projectId: string, mediaId: string): Promise<TranscriptCue[] | null> {
		const row = (
			await this.db.query(
				"SELECT metadata->'transcript' AS transcript FROM host_media WHERE project_id=$1 AND id=$2 AND kind='original'",
				[projectId, mediaId],
			)
		).rows[0];
		if (!row) throw new MediaError("not_found", "Original not found.");
		if (!Array.isArray(row.transcript)) return null;
		return row.transcript.filter(
			(cue): cue is TranscriptCue =>
				!!cue &&
				typeof cue === "object" &&
				Number.isFinite(cue.start) &&
				Number.isFinite(cue.end) &&
				cue.start >= 0 &&
				cue.end > cue.start &&
				typeof cue.text === "string",
		);
	}
}

/** Pass the host's assertProjectAccess; filesystem operations never decide project roles. */
export function createMediaAuthorize(
	pool: MediaDatabase,
	assertProjectAccess: (
		db: Pick<MediaDatabase, "query">,
		userId: string,
		projectId: string,
		action: "read" | "download" | "edit" | "export",
	) => Promise<void>,
): import("./contracts.ts").Authorize<{ userId: string }> {
	return (context, projectId, action) =>
		assertProjectAccess(
			pool,
			context.userId,
			projectId,
			action === "import" || action === "render" ? "edit" : action,
		);
}
