import { createHash, randomUUID } from "node:crypto";
import { Hono } from "hono";
import { z } from "zod";
import { transaction } from "../db/pool.ts";
import { HostError } from "../db/repository.ts";
import type { CredentialStore } from "./credentials.ts";
import { DriveConnector, type DriveGrant, listDriveFolders } from "./drive.ts";
import type { PlanModel } from "./model.ts";
import { DRIVE_SCOPE, type GoogleClient, HostOAuth } from "./oauth.ts";
import { assertOwner, type ConnectorRepository, type DriveConnection } from "./postgres.ts";

export const HEADLESS_DISCLOSURE =
	"Complete sign-in on the host using its system browser, or provision the protected session from your local Kinema sign-in over a secure administrator channel. Transferred ChatGPT sessions currently lack host-specific usage attribution and host-specific revocation. Kinema device-session revocation is separate. Never paste model credentials into this browser.";
function driveReference(projectId: string, grant: DriveConnection | null) {
	return grant?.credentialRef ?? `drive-${createHash("sha256").update(projectId).digest("hex")}`;
}

export type ConnectionOptions = {
	repository: ConnectorRepository;
	credentials: CredentialStore;
	oauth: HostOAuth;
	model: PlanModel;
	google?: GoogleClient;
	/** Native shell opens its system browser and loopback listener. No remote-browser loopback redirects. */
	startSignIn?: (
		oauth: HostOAuth,
		provider: "openai" | "drive",
		completed: () => Promise<void>,
	) => Promise<void>;
};
export class ConnectionService {
	readonly repository: ConnectorRepository;
	private connectors = new Map<string, Set<DriveConnector>>();
	private driveSessions = new Map<string, HostOAuth>();
	constructor(readonly options: ConnectionOptions) {
		this.repository = options.repository;
	}
	driveOAuth(ref: string) {
		if (!/^[a-zA-Z0-9_-]{1,80}$/.test(ref)) throw new Error("Invalid credential reference");
		let oauth = this.driveSessions.get(ref);
		if (!oauth) {
			const store = this.options.credentials;
			oauth = new HostOAuth(
				{
					read: (key) => store.read(`${ref}-${key}`),
					write: (key, value) => store.write(`${ref}-${key}`, value),
					remove: (key) => store.remove(`${ref}-${key}`),
				},
				this.options.google,
			);
			this.driveSessions.set(ref, oauth);
		}
		return oauth;
	}
	async assertBackground() {
		const row = (
			await this.repository.pool.query(
				"SELECT background_authorized,state FROM host_model_connection WHERE singleton",
			)
		).rows[0];
		if (!row?.background_authorized || row.state !== "connected")
			throw new HostError(
				"model_disconnected",
				"Connect the owner account and allow background processing",
				409,
			);
	}
	connector(userId: string, grant: DriveConnection) {
		const connector = new DriveConnector(grant, {
			authorize: async (requested, action, signal) => {
				signal.throwIfAborted();
				await this.repository.authorizeDrive(userId, requested, action === "download");
			},
			accessToken: () => this.driveOAuth(grant.credentialRef).accessToken("drive"),
		});
		let active = this.connectors.get(grant.connectionId);
		if (!active) {
			active = new Set();
			this.connectors.set(grant.connectionId, active);
		}
		active.add(connector);
		return connector;
	}
	release(grant: DriveGrant, connector: DriveConnector) {
		this.connectors.get(grant.connectionId)?.delete(connector);
	}
	stop(connectionId: string) {
		for (const connector of this.connectors.get(connectionId) ?? []) connector.stop();
		this.connectors.delete(connectionId);
	}
	stopAll() {
		for (const id of this.connectors.keys()) this.stop(id);
	}

	async modelStatus() {
		const row = (
			await this.repository.pool.query(
				"SELECT state,background_authorized,verified_at,model FROM host_model_connection WHERE singleton",
			)
		).rows[0];
		return {
			status: String(row?.state ?? "disconnected"),
			model: row?.model ?? null,
			reasoning: this.options.model.verified && row?.verified_at ? "High" : null,
			verifiedAt: this.options.model.verified ? (row?.verified_at ?? null) : null,
			backgroundAuthorized: row?.background_authorized === true,
			message: this.options.startSignIn ? null : HEADLESS_DISCLOSURE,
		};
	}
	async driveStatus(projectId: string) {
		const grant = await this.repository.getDrive(projectId);
		const bytes = (
			await this.repository.pool.query(
				"SELECT COALESCE(SUM(size_bytes),0) AS bytes FROM host_media WHERE project_id=$1 AND kind='original'",
				[projectId],
			)
		).rows[0];
		return {
			status: grant?.state === "active" ? "connected" : grant?.state === "paused" ? "paused" : "disconnected",
			folderId: grant?.rootId ?? null,
			folderName: null,
			includeDescendants: grant?.includeDescendants ?? false,
			autonomousSourcing: grant?.autonomousSourcing ?? false,
			lastScanAt: grant?.lastScanAt ?? null,
			cacheBytes: Number(bytes?.bytes ?? 0),
			maxDownloadBytes: grant?.limits.maxDownloadBytes ?? 1024 ** 3,
			maxCacheBytes: grant?.limits.maxCacheBytes ?? 10 * 1024 ** 3,
			scope: DRIVE_SCOPE,
			configured: Boolean(this.options.google),
			browserSignIn: Boolean(this.options.startSignIn),
			signedIn: Boolean(
				this.options.google &&
					(await this.options.credentials.read(`${driveReference(projectId, grant)}-oauth-drive`)),
			),
		};
	}
	async scan(userId: string, grant: DriveConnection, signal: AbortSignal) {
		const connector = this.connector(userId, grant);
		try {
			return await connector.scan(this.repository.catalog(userId), signal);
		} finally {
			this.release(grant, connector);
		}
	}
}
export type ConnectionEnv = { Variables: { session: { userId: string } } };
const folderSchema = z
	.object({
		folderId: z.string().regex(/^[\w-]{1,256}$/),
		includeDescendants: z.boolean(),
		autonomousSourcing: z.boolean(),
		maxDownloadBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
		maxCacheBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
		scopeConsent: z.literal(true),
	})
	.strict();
/** Mount at /api/editor AFTER authenticated session, origin and CSRF middleware. */
export function createConnectionRoutes(service: ConnectionService) {
	const routes = new Hono<ConnectionEnv>();
	const repo = service.repository;
	for (const path of ["/model", "/model/*", "/projects/:id/drive", "/projects/:id/drive/*"])
		routes.use(path, async (c, next) => {
			await assertOwner(repo.pool, c.get("session").userId, c.req.param("id"));
			await next();
		});
	routes.get("/model", async (c) => c.json(await service.modelStatus()));
	routes.post("/model/connect", async (c) => {
		const input = z.object({ backgroundAuthorized: z.literal(true) }).parse(await c.req.json());
		const owner = c.get("session").userId;
		service.options.model.invalidate();
		await repo.pool.query(
			"UPDATE host_model_connection SET background_authorized=$1,verified_at=NULL,model=NULL WHERE singleton",
			[input.backgroundAuthorized],
		);
		if (service.options.startSignIn)
			await service.options.startSignIn(service.options.oauth, "openai", async () => {
				await transaction(repo.pool, async (db) => {
					await assertOwner(db, owner);
					await db.query(
						"UPDATE host_model_connection SET state='connected',verified_at=NULL,model=NULL,message=NULL WHERE singleton",
					);
				});
			});
		return c.json({
			instructions: service.options.startSignIn ? "Finish signing in with ChatGPT." : HEADLESS_DISCLOSURE,
		});
	});
	routes.post("/model/verify", async (c) => {
		const capability = await service.options.model
			.verifyCapability(AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(60000)]))
			.catch((error) => {
				if (error instanceof HostError) throw error;
				throw new HostError("model_test_failed", "ChatGPT didn’t complete the test. Try again.", 502);
			});
		await transaction(repo.pool, async (db) => {
			await assertOwner(db, c.get("session").userId);
			await db.query(
				"UPDATE host_model_connection SET state='connected',verified_at=clock_timestamp(),model=$1,message=NULL WHERE singleton",
				[capability.displayName],
			);
		});
		return c.json({
			instructions: "Model test passed.",
		});
	});
	routes.post("/model/background", async (c) => {
		const input = z.object({ authorized: z.boolean() }).parse(await c.req.json());
		await repo.pool.query("UPDATE host_model_connection SET background_authorized=$1 WHERE singleton", [
			input.authorized,
		]);
		return c.json({
			instructions: input.authorized
				? "Background processing allowed."
				: "New model and tool calls are paused.",
		});
	});
	routes.post("/model/disconnect", async (c) => {
		service.options.model.invalidate();
		await repo.pool.query(
			"UPDATE host_model_connection SET state='disconnected',background_authorized=false,verified_at=NULL,model=NULL WHERE singleton",
		);
		const result = await service.options.oauth.disconnect("openai");
		return c.json({
			instructions: result.revoked
				? "ChatGPT disconnected."
				: "Disconnected locally. Revoke access in ChatGPT settings.",
		});
	});
	routes.get("/projects/:id/drive", async (c) => c.json(await service.driveStatus(c.req.param("id"))));
	routes.get("/projects/:id/drive/files", async (c) => {
		const grant = await repo.getDrive(c.req.param("id"));
		if (grant?.state !== "active") return c.json({ linked: false, files: [] });
		const { rows } = await repo.pool.query(
			`SELECT c.file_id,c.original_name,c.size_bytes,c.discovery->>'assetId' AS asset_id,
				c.discovery->>'folderName' AS folder_name,c.discovery->>'mimeType' AS mime_type,c.discovery->>'createdTime' AS created_time
			FROM host_drive_catalog c JOIN host_drive_connections d ON d.id=c.connection_id
			WHERE d.id=$1 AND d.project_id=$2 AND d.state='active' AND d.last_complete_scan_at IS NOT NULL
				AND c.can_download AND c.discovery->>'assetId' IS NOT NULL
			ORDER BY lower(c.original_name), c.file_id`,
			[grant.connectionId, grant.projectId],
		);
		return c.json({
			linked: true,
			folderName: rows[0]?.folder_name ?? null,
			scanned: !!grant.lastScanAt,
			files: rows.map((row) => ({
				id: row.asset_id,
				name: row.original_name,
				bytes: Number(row.size_bytes),
				mimeType: row.mime_type,
				createdAt: Date.parse(String(row.created_time)) || 0,
				url: `https://drive.google.com/file/d/${encodeURIComponent(String(row.file_id))}/view`,
			})),
		});
	});
	routes.get("/projects/:id/drive/files/:asset/thumbnail", async (c) => {
		const asset = z
			.string()
			.regex(/^drive:[a-f0-9-]{36}$/)
			.parse(c.req.param("asset"));
		const remote = await repo.remoteAsset(c.req.param("id"), asset);
		if (!remote || remote.grant.state !== "active" || !remote.grant.lastScanAt) return c.body(null, 404);
		const connector = service.connector(c.get("session").userId, remote.grant);
		try {
			const image = await connector.thumbnail(remote.entry.fileId, remote.entry.version, c.req.raw.signal);
			if (!image) return c.body(null, 404);
			c.header("Content-Type", image.type);
			return c.body(image.bytes);
		} finally {
			service.release(remote.grant, connector);
		}
	});
	routes.post("/projects/:id/drive/authorize", async (c) => {
		z.object({ scopeConsent: z.literal(true) })
			.strict()
			.parse(await c.req.json());
		if (!service.options.google || !service.options.startSignIn)
			throw new HostError("drive_unconfigured", "Set up Google sign-in on the host first.", 409);
		const projectId = c.req.param("id");
		const grant = await repo.getDrive(projectId);
		if (grant?.state === "active" || grant?.state === "paused")
			throw new HostError("drive_linked", "Disconnect the linked folder before changing accounts.", 409);
		const oauth = service.driveOAuth(driveReference(projectId, grant));
		const owner = c.get("session").userId;
		await service.options.startSignIn(oauth, "drive", async () => {
			await assertOwner(repo.pool, owner, projectId);
		});
		return c.json({ instructions: "Finish signing in with Google in the host browser." });
	});
	routes.get("/projects/:id/drive/folders", async (c) => {
		const pageToken = z.string().min(1).max(4096).optional().parse(c.req.query("pageToken"));
		const projectId = c.req.param("id");
		const grant = await repo.getDrive(projectId);
		if (grant?.state === "paused")
			throw new HostError("drive_paused", "Resume Drive to browse folders.", 409);
		const oauth = service.driveOAuth(driveReference(projectId, grant));
		const token = await oauth.accessToken("drive").catch(() => {
			throw new HostError("drive_sign_in", "Sign in to Google Drive again on the host.", 409);
		});
		const page = await listDriveFolders(token, pageToken, c.req.raw.signal);
		await assertOwner(repo.pool, c.get("session").userId, projectId);
		return c.json(page);
	});
	routes.post("/projects/:id/drive/connect", async (c) => {
		const input = folderSchema.parse(await c.req.json());
		if (!service.options.google)
			throw new HostError("drive_unconfigured", "Configure a Google OAuth client on the host first.", 409);
		const projectId = c.req.param("id");
		const owner = c.get("session").userId;
		const prior = await repo.getDrive(projectId);
		if (prior) service.stop(prior.connectionId);
		const id = prior?.connectionId ?? randomUUID();
		const credentialRef = driveReference(projectId, prior);
		await transaction(repo.pool, async (db) => {
			await assertOwner(db, owner, projectId);
			await db.query(
				`INSERT INTO host_drive_connections(id,project_id,credential_ref,root_folder_id,include_descendants,autonomous_sourcing,state,limits)
 VALUES($1,$2,$3,$4,$5,$6,'paused',$7::jsonb) ON CONFLICT(id) DO UPDATE SET root_folder_id=excluded.root_folder_id,include_descendants=excluded.include_descendants,autonomous_sourcing=excluded.autonomous_sourcing,state='paused',limits=excluded.limits,last_complete_scan_at=NULL`,
				[
					id,
					projectId,
					credentialRef,
					input.folderId,
					input.includeDescendants,
					input.autonomousSourcing,
					JSON.stringify({
						maxDownloadBytes: input.maxDownloadBytes,
						maxCacheBytes: input.maxCacheBytes,
						scopeConsent: true,
					}),
				],
			);
		});
		const oauth = service.driveOAuth(credentialRef);
		let connected = false;
		try {
			await oauth.accessToken("drive");
			connected = true;
		} catch {
			/* Sign-in is required before external reads. */
		}
		const activate = async (signal: AbortSignal) => {
			await assertOwner(repo.pool, owner, projectId);
			const result = await repo.pool.query(
				"UPDATE host_drive_connections SET state='active' WHERE id=$1 AND state='paused' AND root_folder_id=$2 AND include_descendants=$3",
				[id, input.folderId, input.includeDescendants],
			);
			if (!result.rowCount) throw new HostError("drive_changed", "Drive folder changed. Try again.");
			const grant = await repo.getDrive(projectId);
			if (!grant || grant.connectionId !== id)
				throw new HostError("drive_changed", "Drive folder changed. Try again.");
			return service.scan(owner, grant, signal).catch(() => null);
		};
		if (connected) {
			const count = await activate(c.req.raw.signal);
			return c.json({
				instructions:
					count === null
						? "Folder linked. Sync failed. Try Sync folder again."
						: `Folder linked. ${count} ${count === 1 ? "file" : "files"}.`,
			});
		}
		if (service.options.startSignIn)
			await service.options.startSignIn(oauth, "drive", async () => {
				await activate(AbortSignal.timeout(240000));
			});
		return c.json({ instructions: "Finish Google sign-in on the host." });
	});
	for (const action of ["refresh", "pause", "resume", "disconnect"] as const)
		routes.post(`/projects/:id/drive/${action}`, async (c) => {
			const grant = await repo.getDrive(c.req.param("id"));
			if (!grant && action === "disconnect") {
				const result = await service.driveOAuth(driveReference(c.req.param("id"), null)).disconnect("drive");
				return c.json({
					instructions: result.revoked
						? "Google account disconnected."
						: "Remove Kinema from Google account access to confirm revocation.",
				});
			}
			if (!grant) throw new HostError("not_found", "No linked Drive folder", 404);
			if (action === "refresh") {
				const count = await service.scan(c.get("session").userId, grant, c.req.raw.signal).catch((error) => {
					if (error instanceof HostError) throw error;
					throw new HostError(
						"drive_sync_failed",
						"Couldn’t sync this folder. Check Google Drive access.",
						502,
					);
				});
				return c.json({ instructions: `${count} ${count === 1 ? "file" : "files"} synced.` });
			}
			service.stop(grant.connectionId);
			if (action === "resume") await service.driveOAuth(grant.credentialRef).accessToken("drive");
			await repo.pool.query("UPDATE host_drive_connections SET state=$2 WHERE id=$1", [
				grant.connectionId,
				action === "resume" ? "active" : action === "pause" ? "paused" : "disconnected",
			]);
			if (action === "disconnect") {
				const result = await service.driveOAuth(grant.credentialRef).disconnect("drive");
				return c.json({
					instructions: result.revoked
						? "Drive disconnected. Saved originals remain available."
						: "Drive locally disconnected. Remove Kinema from Google account access to confirm remote revocation.",
				});
			}
			return c.json({
				instructions: action === "pause" ? "External Drive reads paused." : "External Drive reads resumed.",
			});
		});
	routes.post("/projects/:id/drive/verify-access", async (c) => {
		const input = z
			.object({ existingFileId: z.string().regex(/^[\w-]+$/), newFileId: z.string().regex(/^[\w-]+$/) })
			.parse(await c.req.json());
		if (input.existingFileId === input.newFileId)
			throw new HostError("invalid_gate", "Choose distinct existing and newly uploaded children", 400);
		const grant = await repo.getDrive(c.req.param("id"));
		if (!grant) throw new HostError("not_found", "No Drive folder", 404);
		const connector = service.connector(c.get("session").userId, grant);
		try {
			const existing = await connector.verifyReadable(input.existingFileId, c.req.raw.signal);
			const fresh = await connector.verifyReadable(input.newFileId, c.req.raw.signal);
			if (
				!existing.createdTime ||
				!fresh.createdTime ||
				!Number.isFinite(Date.parse(existing.createdTime)) ||
				!Number.isFinite(Date.parse(fresh.createdTime)) ||
				Date.parse(existing.createdTime) > Date.parse(grant.createdAt) ||
				Date.parse(fresh.createdTime) <= Date.parse(grant.createdAt)
			)
				throw new HostError(
					"invalid_gate",
					"Verify one child that existed when linked and one uploaded after linking",
					400,
				);
		} finally {
			service.release(grant, connector);
		}
		await transaction(repo.pool, async (db) => {
			await assertOwner(db, c.get("session").userId, grant.projectId);
			const result = await db.query(
				"UPDATE host_drive_connections SET limits=jsonb_set(limits,'{liveGate}',$4::jsonb) WHERE id=$1 AND state='active' AND root_folder_id=$2 AND include_descendants=$3",
				[
					grant.connectionId,
					grant.rootId,
					grant.includeDescendants,
					JSON.stringify({ ...input, checkedAt: new Date().toISOString() }),
				],
			);
			if (!result.rowCount) throw new HostError("drive_changed", "Drive policy changed during verification");
		});
		return c.json({
			instructions:
				"Both children passed a live bounded content read. Refresh the catalogue before sourcing.",
		});
	});
	return routes;
}
