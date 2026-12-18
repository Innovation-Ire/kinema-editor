import { join } from "node:path";
import type { Hono } from "hono";
import { createAgentService } from "../agent/service.ts";
import type { HostEnv } from "../app.ts";
import type { HostConfig } from "../config.ts";
import { HostError, type HostRepository } from "../db/repository.ts";
import type { JobContext, RunnerOptions } from "../jobs/runner.ts";
import { privateDirectory } from "../media/files.ts";
import { MediaService } from "../media/service.ts";
import { type MusicService, sharedMusicService } from "../music/service.ts";
import type { CredentialStore } from "./credentials.ts";
import { PlanModel } from "./model.ts";
import { type GoogleClient, HostOAuth, signInWithSystemBrowser } from "./oauth.ts";
import { ConnectorRepository } from "./postgres.ts";
import { type ConnectionOptions, ConnectionService, createConnectionRoutes } from "./service.ts";
import { defaultCredentialStore, openSystemBrowser } from "./sign-in.ts";

export type ConnectorRuntimeOptions = {
	music?: MusicService<JobContext>;
	config: HostConfig;
	repository: HostRepository;
	media: MediaService<JobContext>;
	/** Native Mac shell must inject its Keychain-backed store. */
	credentials?: CredentialStore;
	google?: GoogleClient;
	startSignIn?: ConnectionOptions["startSignIn"];
};
export type ConnectorRuntime = {
	agent: RunnerOptions["agent"];
	register(app: Hono<HostEnv>): void;
	close(): Promise<void>;
	connections: ConnectionService;
};

/** Run host migrations first. Construction performs no provider calls or capability claims. */
export async function createConnectorRuntime(options: ConnectorRuntimeOptions): Promise<ConnectorRuntime> {
	const credentials = options.credentials ?? defaultCredentialStore(options.config.dataDir);
	const signIns = new Set<Promise<void>>();
	const signInAbort = new AbortController();
	const startSignIn =
		options.startSignIn ??
		(process.platform === "darwin"
			? async (session: HostOAuth, provider: "openai" | "drive", completed: () => Promise<void>) => {
					const pending = signInWithSystemBrowser(
						session,
						provider,
						openSystemBrowser,
						true,
						signInAbort.signal,
					).then(completed);
					signIns.add(pending);
					void pending.then(
						() => signIns.delete(pending),
						() => {
							signIns.delete(pending);
							console.error("Host sign-in was not completed");
						},
					);
				}
			: undefined);
	let google = options.google;
	if (!google) {
		const stored = await credentials.read("google-client");
		if (stored) {
			const parsed = JSON.parse(stored) as GoogleClient;
			if (
				typeof parsed.clientId !== "string" ||
				typeof parsed.clientSecret !== "string" ||
				!parsed.clientId ||
				!parsed.clientSecret
			)
				throw new Error("Invalid protected Google client configuration");
			google = parsed;
		}
	}
	const oauth = new HostOAuth(credentials, google);
	const model = new PlanModel(() =>
		oauth.accessToken("openai").catch(() => {
			throw new HostError("model_sign_in", "Reconnect ChatGPT and try again.");
		}),
	);
	const connections = new ConnectionService({
		repository: new ConnectorRepository(options.repository.pool),
		credentials,
		oauth,
		model,
		google,
		startSignIn,
	});
	const staging = await privateDirectory(join(options.config.dataDir, "drive-staging"));
	// Only the internal connector receives this import root, never the browser's import service.
	const stagingMedia = new MediaService<JobContext>({ ...options.media.options, importRoots: [staging] });
	const engine = createAgentService({
		music:
			options.music ??
			sharedMusicService({
				media: options.media,
				database: options.repository.pool,
				directory: join(options.config.dataDir, "music-staging"),
			}),
		repository: options.repository,
		media: options.media,
		importer: stagingMedia,
		model,
		connections,
		driveStagingDirectory: staging,
	});
	const abort = new AbortController();
	const active = new Set<Promise<unknown>>();
	let registered = false;
	return {
		connections,
		agent(request, document, lease, signal) {
			if (abort.signal.aborted) return Promise.reject(new Error("Connector runtime is closed"));
			const pending = engine.run(request, document, lease, AbortSignal.any([signal, abort.signal]));
			active.add(pending);
			void pending.then(
				() => active.delete(pending),
				() => active.delete(pending),
			);
			return pending;
		},
		register(app) {
			if (registered || abort.signal.aborted)
				throw new Error("Connector routes already registered or runtime closed");
			registered = true;
			// Parent registers session, exact-origin and CSRF middleware before calling this method.
			app.route("/api/editor", createConnectionRoutes(connections));
		},
		async close() {
			abort.abort();
			signInAbort.abort();
			await Promise.allSettled([...signIns]);
			model.invalidate();
			connections.stopAll();
			await Promise.allSettled([...active]);
		},
	};
}
