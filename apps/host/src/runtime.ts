import { join } from "node:path";
import { createConnectorRuntime, type ConnectorRuntimeOptions } from "./connectors/connector-runtime.ts";
import { createArtifactRoutes } from "./render/routes.ts";
import { createLegacyService } from "./legacy/index.ts";
import { createHostApp } from "./app.ts";
import type { HostConfig } from "./config.ts";
import { PostgresMediaRepository } from "./db/media.ts";
import { migrate } from "./db/migrate.ts";
import { createPool, transaction } from "./db/pool.ts";
import { assertProjectAccess, HostRepository } from "./db/repository.ts";
import { type JobContext, JobRunner, type RunnerOptions } from "./jobs/runner.ts";
import { createToolRunner } from "./media/process.ts";
import { createMediaRoutes } from "./media/routes.ts";
import { MediaService } from "./media/service.ts";
import { createRenderService } from "./render/core-adapter.ts";
import { SessionService } from "./security/sessions.ts";

export async function createRuntime(
	config: HostConfig,
	migrationsDirectory?: string,
	connectorOptions: Pick<ConnectorRuntimeOptions, "credentials" | "google" | "startSignIn"> = {},
) {
	const pool = createPool(config.databaseUrl);
	try {
		await migrate(pool, migrationsDirectory);
	} catch (error) {
		await pool.end();
		throw error;
	}
	const repository = new HostRepository(pool);
	const sessions = new SessionService(pool, {
		origin: config.origin,
		setupToken: config.setupToken,
		allowLoopbackHttp: config.origin.startsWith("http://"),
	});
	const mediaRepository = new PostgresMediaRepository(pool);
	const media = new MediaService<JobContext>({
		root: join(config.dataDir, "media"),
		importRoots: config.mediaRoots,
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
	const renderer = createRenderService({ root: join(config.dataDir, "artifacts"), media });
	const services = { config, repository, sessions, media, renderer, mediaRepository };
	const connectors = await createConnectorRuntime({ config, repository, media, ...connectorOptions });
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
		}),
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
	const legacy = createLegacyService({ pool, sessions, config: { origin: config.origin } });
	app.all("/api/*", (c) => legacy.fetch(c.req.raw));
	let runner: JobRunner | undefined;
	return {
		...services,
		app,
		start(agent: RunnerOptions["agent"] = connectors.agent) {
			if (runner) throw new Error("Host runner already started");
			runner = new JobRunner({ repository, media, renderer, agent });
			runner.start();
		},
		async close() {
			await runner?.stop();
			await connectors.close();
			await pool.end();
		},
	};
}
