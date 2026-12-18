import { randomUUID } from "node:crypto";
import { type Pool, type Queryable, type Row, transaction } from "../db/pool.ts";
import { assertProjectAccess, HostError } from "../db/repository.ts";
import type { DriveCatalog, DriveCatalogEntry, DriveGrant } from "./drive.ts";

export async function initializeConnectorSchema(pool: Pool) {
	await transaction(pool, async (db) => {
		await db.query("SELECT pg_advisory_xact_lock(198562014)");
		await db.query(`CREATE TABLE IF NOT EXISTS host_model_connection (
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton), credential_ref text NOT NULL,
 background_authorized boolean NOT NULL DEFAULT false, verified_at timestamptz, model text,
 state text NOT NULL DEFAULT 'disconnected' CHECK(state IN ('connected','disconnected')), message text);
 CREATE TABLE IF NOT EXISTS host_agent_usage (
 bucket text NOT NULL, day date NOT NULL, tokens bigint NOT NULL CHECK(tokens>=0), PRIMARY KEY(bucket,day));
 CREATE TABLE IF NOT EXISTS host_agent_reservations (
 id text PRIMARY KEY, request_id text NOT NULL REFERENCES host_requests(id), requester_id text NOT NULL,
 project_id text NOT NULL, day date NOT NULL, reserved bigint NOT NULL CHECK(reserved>0), settled boolean NOT NULL DEFAULT false);
 CREATE TABLE IF NOT EXISTS host_drive_job_usage (
 request_id text PRIMARY KEY REFERENCES host_requests(id), bytes bigint NOT NULL CHECK(bytes>=0));
 INSERT INTO host_model_connection(singleton,credential_ref) VALUES(true,'oauth-openai') ON CONFLICT DO NOTHING;`);
	});
}
export async function assertOwner(db: Queryable, userId: string, projectId?: string) {
	const owner = (
		await db.query(
			"SELECT o.user_id FROM host_owner o JOIN users u ON u.id=o.user_id WHERE o.user_id=$1 AND u.removed_at IS NULL FOR SHARE OF o,u",
			[userId],
		)
	).rows[0];
	if (!owner) throw new HostError("forbidden", "Only the host owner can manage connections", 403);
	if (projectId) await assertProjectAccess(db, userId, projectId, "read");
}
export type DriveLimits = {
	maxDownloadBytes: number;
	maxCacheBytes: number;
	scopeConsent: true;
	liveGate?: { existingFileId: string; newFileId: string; checkedAt: string };
};
export type DriveConnection = DriveGrant & {
	credentialRef: string;
	autonomousSourcing: boolean;
	state: string;
	limits: DriveLimits;
	lastScanAt: string | null;
	createdAt: string;
};
export function connection(row: Row): DriveConnection {
	return {
		projectId: String(row.project_id),
		connectionId: String(row.id),
		rootId: String(row.root_folder_id),
		includeDescendants: row.include_descendants === true,
		credentialRef: String(row.credential_ref),
		createdAt: new Date(String(row.created_at)).toISOString(),
		autonomousSourcing: row.autonomous_sourcing === true,
		state: String(row.state),
		limits: row.limits as DriveLimits,
		lastScanAt: row.last_complete_scan_at ? new Date(String(row.last_complete_scan_at)).toISOString() : null,
	};
}
export class ConnectorRepository {
	constructor(readonly pool: Pool) {}
	async getDrive(projectId: string): Promise<DriveConnection | null> {
		const row = (
			await this.pool.query(
				"SELECT * FROM host_drive_connections WHERE project_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1",
				[projectId],
			)
		).rows[0];
		return row ? connection(row) : null;
	}
	async authorizeDrive(userId: string, grant: DriveGrant, download: boolean) {
		return transaction(this.pool, async (db) => {
			await assertProjectAccess(db, userId, grant.projectId, download ? "download" : "read");
			const row = (
				await db.query("SELECT * FROM host_drive_connections WHERE id=$1 AND project_id=$2 FOR SHARE", [
					grant.connectionId,
					grant.projectId,
				])
			).rows[0];
			if (
				!row ||
				row.state !== "active" ||
				row.root_folder_id !== grant.rootId ||
				row.include_descendants !== grant.includeDescendants
			)
				throw new HostError("drive_unavailable", "Drive connection is paused, changed or disconnected", 403);
			return connection(row);
		});
	}
	catalog(userId: string): DriveCatalog {
		return {
			completeScan: async (grant, entries, scannedAt) => {
				await transaction(this.pool, async (db) => {
					await assertProjectAccess(db, userId, grant.projectId, "read");
					const current = (
						await db.query("SELECT * FROM host_drive_connections WHERE id=$1 FOR UPDATE", [
							grant.connectionId,
						])
					).rows[0];
					if (
						!current ||
						current.state !== "active" ||
						current.root_folder_id !== grant.rootId ||
						current.include_descendants !== grant.includeDescendants
					)
						throw new HostError("drive_changed", "Drive policy changed during scan");
					const scanId = randomUUID();
					for (const item of entries) {
						if (item.connectionId !== grant.connectionId || item.projectId !== grant.projectId)
							throw new Error("Catalogue project mismatch");
						await db.query(
							`INSERT INTO host_drive_catalog(connection_id,file_id,version,original_name,parent_id,size_bytes,checksum,can_download,discovery,seen_scan_id)
 VALUES($1,$2,$3,$4,$5,$6,$7,true,$8::jsonb,$9) ON CONFLICT(connection_id,file_id,version) DO UPDATE SET original_name=excluded.original_name,parent_id=excluded.parent_id,can_download=true,discovery=excluded.discovery || jsonb_build_object('assetId',COALESCE(host_drive_catalog.discovery->>'assetId',excluded.discovery->>'assetId')),seen_scan_id=excluded.seen_scan_id`,
							[
								grant.connectionId,
								item.fileId,
								item.version,
								item.name,
								item.parentIds[0] ?? grant.rootId,
								String(item.bytes),
								item.sha256 ?? item.md5 ?? null,
								JSON.stringify({ ...item, assetId: `drive:${randomUUID()}` }),
								scanId,
							],
						);
					}
					await db.query(
						"UPDATE host_drive_catalog SET can_download=false WHERE connection_id=$1 AND seen_scan_id<>$2",
						[grant.connectionId, scanId],
					);
					await db.query("UPDATE host_drive_connections SET last_complete_scan_at=$2 WHERE id=$1", [
						grant.connectionId,
						new Date(scannedAt),
					]);
				});
			},
		};
	}
	async candidates(projectId: string, includeRemote: boolean, query: string, cursor?: string) {
		const normalized = query.trim();
		if (!normalized || normalized.length > 2000 || (cursor !== undefined && (cursor.length > 256 || !cursor)))
			throw new HostError("invalid_search", "Invalid search query or cursor", 400);
		// Literal case-insensitive substring matching; '*' explicitly browses the full catalogue.
		const rows = (
			await this.pool.query(
				`WITH candidates AS (
 SELECT id AS asset_id,original_name AS description FROM host_media
 WHERE project_id=$1 AND kind='original' AND status='ready'
 UNION ALL
 SELECT c.discovery->>'assetId' AS asset_id,c.original_name AS description
 FROM host_drive_catalog c JOIN host_drive_connections d ON d.id=c.connection_id
 WHERE $2::boolean AND d.project_id=$1 AND d.state='active' AND d.autonomous_sourcing
 AND d.limits->'liveGate' IS NOT NULL AND c.can_download AND c.media_id IS NULL
 AND c.discovery->>'assetId' IS NOT NULL
 ) SELECT asset_id,description FROM candidates
 WHERE ($3='*' OR strpos(lower(description),lower($3))>0)
 AND ($4::text IS NULL OR asset_id COLLATE "C">$4 COLLATE "C")
 ORDER BY asset_id COLLATE "C" LIMIT 51`,
				[projectId, includeRemote, normalized, cursor ?? null],
			)
		).rows;
		const items = rows
			.slice(0, 50)
			.map((row) => ({ assetId: String(row.asset_id), description: String(row.description) }));
		return { items, nextCursor: rows.length > 50 ? items.at(-1)?.assetId : undefined };
	}
	async remoteAsset(
		projectId: string,
		assetId: string,
	): Promise<{ grant: DriveConnection; entry: DriveCatalogEntry; mediaId?: string } | null> {
		if (!assetId.startsWith("drive:")) return null;
		const row = (
			await this.pool.query(
				`SELECT c.discovery,c.media_id,d.* FROM host_drive_catalog c JOIN host_drive_connections d ON d.id=c.connection_id WHERE d.project_id=$1 AND c.discovery->>'assetId'=$2 AND c.can_download`,
				[projectId, assetId],
			)
		).rows[0];
		if (!row) throw new HostError("not_found", "Project asset no longer available", 404);
		return {
			grant: connection(row),
			entry: row.discovery as DriveCatalogEntry,
			mediaId: row.media_id ? String(row.media_id) : undefined,
		};
	}
	async reserveDownload(requestId: string, bytes: number, maximum: number) {
		if (!Number.isSafeInteger(bytes) || bytes <= 0 || !Number.isSafeInteger(maximum) || maximum <= 0)
			throw new Error("Invalid transfer allowance");
		await transaction(this.pool, async (db) => {
			await db.query(
				"INSERT INTO host_drive_job_usage(request_id,bytes) VALUES($1,0) ON CONFLICT DO NOTHING",
				[requestId],
			);
			const result = await db.query(
				"UPDATE host_drive_job_usage SET bytes=bytes+$2 WHERE request_id=$1 AND bytes+$2<=$3 RETURNING request_id",
				[requestId, bytes, maximum],
			);
			if (!result.rowCount)
				throw new HostError("transfer_limit", "This request's durable download allowance is exhausted", 429);
		});
	}

	async recordUsage(requesterId: string, projectId: string, tokens: number) {
		if (!Number.isSafeInteger(tokens) || tokens < 0) throw new Error("Invalid model usage");
		await transaction(this.pool, async (db) => {
			await assertProjectAccess(db, requesterId, projectId, "ask");
			await db.query(
				`INSERT INTO host_agent_usage(bucket,day,tokens) VALUES($1,CURRENT_DATE,$3),($2,CURRENT_DATE,$3)
				 ON CONFLICT(bucket,day) DO UPDATE SET tokens=host_agent_usage.tokens+EXCLUDED.tokens`,
				[`project:${projectId}`, `requester:${requesterId}`, tokens],
			);
		});
	}
}
