import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { MediaRecord, MediaRepository, TranscriptCue, UploadRecord } from "../media/contracts.ts";
import { type Client, type Pool, type Queryable, type Row, requiredRow, transaction } from "./pool.ts";
import { HostError } from "./repository.ts";

function safeNumber(value: unknown): number {
	const number = Number(value);
	if (!Number.isSafeInteger(number) || number < 0)
		throw new Error("Media byte count exceeds the service's safe integer range");
	return number;
}
function mediaRecord(row: Row): MediaRecord {
	const metadata = row.metadata as {
		descriptor: MediaRecord["descriptor"];
		probe: MediaRecord["probe"];
		contentType: string;
		musicProvenance?: MediaRecord["musicProvenance"];
	};
	if (!metadata?.descriptor || !metadata.probe || !metadata.contentType)
		throw new Error("Media metadata is incomplete");
	return {
		id: String(row.id),
		projectId: String(row.project_id),
		fingerprint: String(row.sha256),
		filename: String(row.original_name),
		contentType: metadata.contentType,
		...(metadata.musicProvenance ? { musicProvenance: metadata.musicProvenance } : {}),
		size: safeNumber(row.size_bytes),
		path: String(row.local_path),
		descriptor: metadata.descriptor,
		probe: metadata.probe,
	};
}
function uploadRecord(row: Row): UploadRecord {
	return {
		id: String(row.id),
		projectId: String(row.project_id),
		filename: String(row.filename),
		contentType: String(row.content_type),
		size: safeNumber(row.size_bytes),
		checksum: String(row.checksum),
		offset: safeNumber(row.committed_offset),
		expiresAt: safeNumber(row.expires_at),
		...(row.media_id ? { mediaId: String(row.media_id) } : {}),
	};
}
function validateUpload(record: UploadRecord): void {
	for (const number of [record.size, record.offset, record.expiresAt])
		if (!Number.isSafeInteger(number) || number < 0)
			throw new HostError("invalid_upload", "Invalid upload counter", 400);
	if (record.offset > record.size || !/^[a-f0-9]{64}$/.test(record.checksum))
		throw new HostError("invalid_upload", "Invalid upload identity", 400);
}

/** Trusted service adapter: MediaService performs requester authorization and filesystem validation. */
export class PostgresMediaRepository implements MediaRepository {
	readonly pool: Pool;
	private readonly uploads = new AsyncLocalStorage<{ client: Client; projectId: string }>();
	constructor(pool: Pool) {
		this.pool = pool;
	}
	private db(projectId: string): Queryable {
		const active = this.uploads.getStore();
		if (active && active.projectId !== projectId)
			throw new HostError("forbidden", "Upload callback cannot access another project", 403);
		return active?.client ?? this.pool;
	}
	async get(projectId: string, id: string): Promise<MediaRecord | null> {
		const row = (
			await this.db(projectId).query(
				"SELECT * FROM host_media WHERE project_id=$1 AND id=$2 AND kind='original'",
				[projectId, id],
			)
		).rows[0];
		return row ? mediaRecord(row) : null;
	}
	async list(projectId: string, limit = 100, afterId = ""): Promise<MediaRecord[]> {
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200)
			throw new HostError("invalid_limit", "Invalid media page size", 400);
		return (
			await this.db(projectId).query(
				"SELECT * FROM host_media WHERE project_id=$1 AND kind='original' AND id>$2 ORDER BY id LIMIT $3",
				[projectId, afterId, limit],
			)
		).rows.map(mediaRecord);
	}
	async put(record: MediaRecord, beforeCommit?: () => Promise<void>): Promise<MediaRecord> {
		if (
			!Number.isSafeInteger(record.size) ||
			record.size < 0 ||
			record.descriptor.id !== record.id ||
			record.descriptor.fingerprint !== record.fingerprint
		)
			throw new HostError("invalid_media", "Media descriptor does not match original", 400);
		const work = async (db: Queryable) => {
			await beforeCommit?.();
			await db.query(
				`INSERT INTO host_media(id,project_id,kind,original_name,local_path,sha256,size_bytes,status,metadata)
    VALUES($1,$2,'original',$3,$4,$5,$6,'ready',$7::jsonb)
    ON CONFLICT(project_id,sha256,kind) ${record.musicProvenance ? `DO UPDATE SET metadata=jsonb_set(host_media.metadata,'{musicProvenance}',COALESCE(host_media.metadata->'musicProvenance','{}'::jsonb) || (EXCLUDED.metadata->'musicProvenance'))` : "DO NOTHING"}`,
				[
					record.id,
					record.projectId,
					record.filename,
					record.path,
					record.fingerprint,
					record.size,
					JSON.stringify({
						descriptor: record.descriptor,
						probe: record.probe,
						contentType: record.contentType,
						...(record.musicProvenance ? { musicProvenance: record.musicProvenance } : {}),
					}),
				],
			);
			const row = requiredRow(
				await db.query(
					"SELECT * FROM host_media WHERE project_id=$1 AND sha256=$2 AND kind='original' FOR UPDATE",
					[record.projectId, record.fingerprint],
				),
			);
			const saved = mediaRecord(row);
			if (saved.size !== record.size)
				throw new HostError("media_conflict", "Matching fingerprint has inconsistent size");
			if (!row.video_id) {
				const owner = (
					await db.query(
						"SELECT o.user_id FROM host_owner o JOIN users u ON u.id=o.user_id WHERE u.removed_at IS NULL",
					)
				).rows[0];
				if (!owner)
					throw new HostError("owner_required", "Host owner is required to register review media", 409);
				const videoId = randomUUID();
				const now = Date.now();
				const picture = saved.probe.streams.find((stream) => stream.kind === "video");
				await db.query(
					`INSERT INTO videos(id,project_id,kind,title,status,resolution_tier,version_stack_id,version_number,duration_seconds,width,height,frame_rate,codec,uploaded_by_id,created_at,updated_at)
				 VALUES($1,$2,'raw',$3,'ready',$4,$5,1,$6,$7,$8,$9,$10,$11,$12,$12)`,
					[
						videoId,
						saved.projectId,
						saved.filename,
						(picture?.height ?? 0) > 1080 ? "2160p" : "1080p",
						videoId,
						saved.probe.duration,
						picture?.width ?? null,
						picture?.height ?? null,
						saved.descriptor.frameRate.numerator / saved.descriptor.frameRate.denominator,
						picture?.codec ?? null,
						owner.user_id,
						now,
					],
				);
				await db.query(
					`INSERT INTO video_files(video_id,role,status,filename,content_type,size_bytes,sha256,updated_at)
				 VALUES($1,'source','ready',$2,$3,$4,$5,$6)`,
					[videoId, saved.filename, saved.contentType, saved.size, saved.fingerprint, now],
				);
				await db.query("UPDATE host_media SET video_id=$2 WHERE id=$1", [saved.id, videoId]);
			}
			await beforeCommit?.();
			return saved;
		};
		return this.uploads.getStore() ? work(this.db(record.projectId)) : transaction(this.pool, work);
	}
	async relink(projectId: string, id: string, path: string): Promise<void> {
		const result = await this.db(projectId).query(
			"UPDATE host_media SET local_path=$3,status='ready' WHERE project_id=$1 AND id=$2 AND kind='original'",
			[projectId, id, path],
		);
		if (result.rowCount !== 1) throw new HostError("not_found", "Media not found", 404);
	}
	async createUpload(record: UploadRecord): Promise<void> {
		validateUpload(record);
		if (record.offset !== 0 || record.mediaId)
			throw new HostError("invalid_upload", "New uploads must start empty", 400);
		await this.db(record.projectId).query(
			`INSERT INTO host_media_transfers(id,project_id,filename,content_type,size_bytes,checksum,committed_offset,expires_at)
   VALUES($1,$2,$3,$4,$5,$6,0,$7)`,
			[
				record.id,
				record.projectId,
				record.filename,
				record.contentType,
				record.size,
				record.checksum,
				record.expiresAt,
			],
		);
	}
	async withUpload<T>(
		projectId: string,
		id: string,
		task: (record: UploadRecord, save: (next: UploadRecord) => Promise<void>) => Promise<T>,
	): Promise<T> {
		if (this.uploads.getStore()) throw new Error("Nested upload transactions are not supported");
		return transaction(this.pool, async (client) => {
			await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,2))", [
				JSON.stringify([projectId, id]),
			]);
			const row = (
				await client.query("SELECT * FROM host_media_transfers WHERE project_id=$1 AND id=$2 FOR UPDATE", [
					projectId,
					id,
				])
			).rows[0];
			if (!row) throw new HostError("not_found", "Upload not found", 404);
			let current = uploadRecord(row);
			let open = true;
			try {
				return await this.uploads.run({ client, projectId }, () =>
					task({ ...current }, async (next) => {
						if (!open) throw new Error("Upload transaction is closed");
						validateUpload(next);
						if (
							next.id !== current.id ||
							next.projectId !== current.projectId ||
							next.filename !== current.filename ||
							next.contentType !== current.contentType ||
							next.size !== current.size ||
							next.checksum !== current.checksum ||
							next.offset < current.offset ||
							(next.expiresAt !== current.expiresAt && next.expiresAt !== 0) ||
							(current.mediaId && next.mediaId !== current.mediaId)
						)
							throw new HostError("upload_conflict", "Upload identity or committed bytes cannot change");
						if (next.mediaId && next.offset !== next.size)
							throw new HostError("incomplete_upload", "Upload is incomplete");
						if (next.mediaId) {
							const media = (
								await client.query(
									"SELECT id FROM host_media WHERE project_id=$1 AND id=$2 AND sha256=$3 AND size_bytes=$4 AND kind='original' AND status='ready'",
									[projectId, next.mediaId, next.checksum, next.size],
								)
							).rows[0];
							if (!media)
								throw new HostError("media_conflict", "Completed upload must match a verified original");
						}
						await client.query(
							"UPDATE host_media_transfers SET committed_offset=$3,expires_at=$4,media_id=$5 WHERE project_id=$1 AND id=$2",
							[projectId, id, next.offset, next.expiresAt, next.mediaId ?? null],
						);
						current = { ...next };
					}),
				);
			} finally {
				open = false;
			}
		});
	}
	async transcript(projectId: string, mediaId: string): Promise<TranscriptCue[] | null> {
		const row = (
			await this.db(projectId).query(
				`SELECT t.cues FROM host_media_transcripts t JOIN host_media m ON m.id=t.media_id WHERE m.project_id=$1 AND m.id=$2`,
				[projectId, mediaId],
			)
		).rows[0];
		return row ? (row.cues as TranscriptCue[]) : null;
	}
	async putTranscript(projectId: string, mediaId: string, cues: TranscriptCue[]): Promise<void> {
		for (const cue of cues)
			if (
				!Number.isFinite(cue.start) ||
				!Number.isFinite(cue.end) ||
				cue.start < 0 ||
				cue.end <= cue.start ||
				typeof cue.text !== "string"
			)
				throw new HostError("invalid_transcript", "Invalid transcript cue", 400);
		const result = await this.db(projectId).query(
			`INSERT INTO host_media_transcripts(media_id,cues)
   SELECT id,$3::jsonb FROM host_media WHERE project_id=$1 AND id=$2
   ON CONFLICT(media_id) DO UPDATE SET cues=EXCLUDED.cues,updated_at=clock_timestamp() RETURNING media_id`,
			[projectId, mediaId, JSON.stringify(cues)],
		);
		if (result.rowCount !== 1) throw new HostError("not_found", "Media not found", 404);
	}
}
