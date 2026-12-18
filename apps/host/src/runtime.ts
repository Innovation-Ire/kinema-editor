import { join } from "node:path";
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

export async function createRuntime(config: HostConfig, migrationsDirectory?: string) {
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
	const app = createHostApp({
		...services,
		editor: {
			repository,
			media,
			artifactUrl: (id) => `/api/editor/artifacts/${encodeURIComponent(id)}`,
			modelStatus: async () => ({
				status: "disconnected",
				model: null,
				reasoning: null,
				verifiedAt: null,
				backgroundAuthorized: false,
				message: "Connect ChatGPT on this host to enable agent requests.",
			}),
		},
	});
	app.route(
		"/api/editor",
		createMediaRoutes({
			media,
			list: (project, limit, after) => mediaRepository.list(project, limit, after),
		}),
	);
	let runner: JobRunner | undefined;
	return {
		...services,
		app,
		start(agent: RunnerOptions["agent"]) {
			if (runner) throw new Error("Host runner already started");
			runner = new JobRunner({ repository, media, renderer, agent });
			runner.start();
		},
		async close() {
			await runner?.stop();
			await pool.end();
		},
	};
}
