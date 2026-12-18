import { join } from "node:path";
import { createHostApp } from "./app.ts";
import type { HostConfig } from "./config.ts";
import { type ConnectorRuntimeOptions, createConnectorRuntime } from "./connectors/connector-runtime.ts";
import { PostgresMediaRepository } from "./db/media.ts";
import { migrate } from "./db/migrate.ts";
import { createPool, transaction } from "./db/pool.ts";
import { assertProjectAccess, HostError, HostRepository } from "./db/repository.ts";
import { type JobContext, JobRunner, type RunnerOptions } from "./jobs/runner.ts";
import { IndexedMediaService, LegacyLifecycle } from "./legacy/lifecycle.ts";
import { maintainLegacyStores } from "./legacy/maintenance.ts";
import { PostgresObjectStore } from "./legacy/objects.ts";
import { createLegacyService } from "./legacy/service.ts";
import { createMaintenance } from "./maintenance.ts";
import { createToolRunner } from "./media/process.ts";
import { createReviewMedia } from "./media/review.ts";
import { ApprovedMediaRoots } from "./media/roots.ts";
import { createMediaRoutes } from "./media/routes.ts";
import { createMusicRoutes } from "./music/routes.ts";
import { createRenderService } from "./render/core-adapter.ts";
import { createArtifactRoutes } from "./render/routes.ts";
import { SessionService } from "./security/sessions.ts";

export async function createRuntime(
	config: HostConfig,
	migrationsDirectory?: string,
	connectorOptions: Pick<ConnectorRuntimeOptions, "credentials" | "google" | "startSignIn"> = {},
) {
	const pool = createPool(config.databaseUrl);
	let initializedConnectors: Awaited<ReturnType<typeof createConnectorRuntime>> | undefined;
	try {
		await migrate(pool, migrationsDirectory);
		const repository = new HostRepository(pool);
		const sessions = new SessionService(pool, {
			origin: config.origin,
			setupToken: config.setupToken,
			allowLoopbackHttp: config.origin.startsWith("http://"),
		});
		const mediaRepository = new PostgresMediaRepository(pool);
		const media = new IndexedMediaService<JobContext>({
			root: join(config.dataDir, "media"),
			importRoots: config.mediaRoots,
			transcription: config.transcription,
			repository: mediaRepository,
			run: createToolRunner({ ffmpeg: config.ffmpeg, ffprobe: config.ffprobe }),
			authorize: async (context, projectId, action) => {
				if (context.lease) {
					const request = await repository.authorizeTool(context.lease, action === "import");
					if (request.project_id !== projectId || request.requester_id !== context.userId)
						throw new Error("Job project identity mismatch");
				}
				await transaction(pool, (db) =>
					assertProjectAccess(
						db,
						context.userId,
						projectId,
						action === "import" || action === "render" ? "edit" : action,
					),
				);
			},
		});
		await media.initialize();
		const renderer = createRenderService({ root: join(config.dataDir, "artifacts"), media });
		const services = { config, repository, sessions, media, renderer, mediaRepository };
		const connectors = await createConnectorRuntime({ config, repository, media, ...connectorOptions });
		initializedConnectors = connectors;
		const app = createHostApp({
			...services,
			editor: {
				repository,
				media,
				artifactUrl: (id) => `/api/editor/artifacts/${encodeURIComponent(id)}`,
				modelStatus: async () => {
					const status = await connectors.connections.modelStatus();
					return {
						...status,
						status: ["connected", "expired", "limited"].includes(status.status)
							? (status.status as "connected" | "expired" | "limited")
							: "disconnected",
						model: status.model == null ? null : String(status.model),
						verifiedAt: status.verifiedAt == null ? null : new Date(String(status.verifiedAt)).toISOString(),
						message: status.message == null ? null : String(status.message),
					};
				},
			},
		});
		app.route(
			"/api/editor",
			createMediaRoutes({
				media,
				list: (project, limit, after) => mediaRepository.list(project, limit, after),
				roots: new ApprovedMediaRoots({
					media,
					roots: config.mediaRoots,
					identityKey: config.setupToken,
					assertOwner: async ({ userId }) => {
						const owner = await pool.query("SELECT user_id FROM host_owner WHERE user_id=$1", [userId]);
						if (!owner.rowCount)
							throw new HostError("forbidden", "Only the host owner can access approved roots", 403);
					},
				}),
			}),
		);
		app.route(
			"/api/editor",
			createMusicRoutes({ media, database: pool, directory: join(config.dataDir, "music-staging") }),
		);
		connectors.register(app);
		app.route(
			"/api/editor",
			createArtifactRoutes({
				repository,
				root: join(config.dataDir, "artifacts"),
				assertProjectAccess,
			}),
		);
		const objects = new PostgresObjectStore(pool, join(config.dataDir, "legacy-objects"));
		await objects.initialize();
		let watcher: LegacyLifecycle<JobContext> | undefined;
		const maintenance = createMaintenance(
			async () => {
				if (!watcher && config.watchRoots?.length) {
					const owner = (await pool.query("SELECT user_id FROM host_owner")).rows[0];
					if (owner) {
						const candidate = new LegacyLifecycle({
							pool,
							media,
							context: { userId: String(owner.user_id) },
							roots: config.watchRoots,
							onError: (error) => console.error("Host watcher failed", error),
						});
						try {
							await candidate.start();
							watcher = candidate;
						} catch (error) {
							await candidate.stop();
							throw error;
						}
					}
				}
				await maintainLegacyStores(pool, objects);
			},
			(error) => console.error("Host maintenance failed", error),
		);
		const legacy = createLegacyService({
			objects,
			pool,
			sessions,
			config: { origin: config.origin, dataDir: config.dataDir },
			media: createReviewMedia({
				pool,
				media,
				artifactRoot: join(config.dataDir, "artifacts"),
				thumbnailRoot: join(config.dataDir, "thumbnails"),
			}),
		});
		app.all("/api/*", (c) => legacy.fetch(c.req.raw));
		let runner: JobRunner | undefined;
		return {
			...services,
			app,
			start(agent: RunnerOptions["agent"] = connectors.agent) {
				if (runner) throw new Error("Host runner already started");
				runner = new JobRunner({ repository, media, renderer, agent });
				runner.start();
				maintenance.start();
			},
			async close() {
				await maintenance.stop();
				await watcher?.stop();
				await runner?.stop();
				await connectors.close();
				await pool.end();
			},
		};
	} catch (error) {
		try {
			await initializedConnectors?.close();
		} finally {
			await pool.end();
		}
		throw error;
	}
}
