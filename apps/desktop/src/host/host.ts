// Kinema local host: the real apps/worker/app.ts Hono app in an Electron
// utilityProcess, behind binding-level shims (src/host/env.ts), served on
// 127.0.0.1 with the desktop-only routes (/api/local, MCP tools) in front.
// Started by src/main/host-process.ts, which sends `init` and gets `ready`.
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { LocalWorkspace, PresenterEvent } from "../shared/bridge.ts";
import type { HostInit, HostRpc, HostToMain, HostWorkspace, MainToHost } from "../shared/host-protocol.ts";
import { DESKTOP_ORIGINS } from "../shared/origins.ts";
import { applyMigrations, D1Shim } from "./d1.ts";
import { WebSocketPair } from "./durable-objects.ts";
import { createLocalEnv, startCron } from "./env.ts";
import {
	type Caller,
	createLocalRoutes,
	type LocalPlaybackUrl,
	type LocalRoutesDeps,
	type LocalVideo,
} from "./local-routes.ts";
import { handleMcp } from "./mcp-proxy.ts";
import { MuxEmulator } from "./mux/emulator.ts";
import { R2Store } from "./r2-store.ts";
import { createS3Handler } from "./s3-emulator.ts";
import { installFetchInterceptor, rewriteResponse, startLocalServer } from "./server.ts";
import { WorkspaceIndexer } from "./watcher/indexer.ts";
import { installWorkerdPolyfills } from "./workerd-polyfills.ts";

const bootStarted = performance.now();
installWorkerdPolyfills();
(globalThis as Record<string, unknown>).WebSocketPair ??= WebSocketPair;

const BUCKET_NAME = "kinema";
const WINDOW_KEY_NAME = "Kinema Desktop";
const AGENT_KEY_NAME = "Local agents";
const KINEMA_ORIGINS = [DESKTOP_ORIGINS.app, DESKTOP_ORIGINS.api];
/** What the window's requests use for Mux URLs (src/main/local-scheme.ts serves it). */
const WINDOW_MUX_BASE = "kinema-local://mux";

// ---------------------------------------------------------------------------
// Messaging with main (Electron parentPort), or stdin/stdout when run alone.

type ParentPort = {
	postMessage(message: unknown): void;
	on(event: "message", listener: (event: { data: MainToHost }) => void): void;
};
const parentPort = (process as unknown as { parentPort?: ParentPort }).parentPort;

function send(message: HostToMain): void {
	if (parentPort) parentPort.postMessage(message);
	else process.stdout.write(`${JSON.stringify(message)}\n`);
}

function log(level: "info" | "warn" | "error", message: string, extra?: unknown): void {
	const detail = extra instanceof Error ? { message: extra.message, stack: extra.stack } : extra;
	send({ type: "log", level, message, ...(detail === undefined ? {} : { extra: detail }) });
}

let rpcSeq = 0;
const rpcPending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
function rpc<T>(call: HostRpc): Promise<T> {
	const id = ++rpcSeq;
	return new Promise<T>((resolve, reject) => {
		rpcPending.set(id, { resolve: resolve as (v: unknown) => void, reject });
		send({ type: "rpc", id, ...call });
	});
}

const listeners: ((message: MainToHost) => void)[] = [];
if (parentPort) parentPort.on("message", (event) => dispatch(event.data));
function dispatch(message: MainToHost): void {
	if (message.type === "rpc-result") {
		const pending = rpcPending.get(message.id);
		rpcPending.delete(message.id);
		if (message.error) pending?.reject(new Error(message.error));
		else pending?.resolve(message.result);
		return;
	}
	for (const listener of listeners) listener(message);
}

function waitForInit(): Promise<HostInit> {
	if (!parentPort) {
		const raw = process.env.KINEMA_HOST_INIT;
		if (!raw) throw new Error("KINEMA_HOST_INIT is required when the host runs outside Electron");
		return Promise.resolve(JSON.parse(raw) as HostInit);
	}
	return new Promise((resolve) => {
		const listener = (message: MainToHost) => {
			if (message.type !== "init") return;
			listeners.splice(listeners.indexOf(listener), 1);
			resolve(message);
		};
		listeners.push(listener);
	});
}

// ---------------------------------------------------------------------------
// Secrets the shims share with the Worker (S3 keys, Mux signing, webhook).

type Secrets = {
	version: 1;
	s3AccessKeyId: string;
	s3SecretAccessKey: string;
	webhookSecret: string;
	muxKid: string;
	muxPrivateKeyPem: string;
	muxPublicKeyPem: string;
	/** Desktop's API keys from the previous launch, revoked at boot. */
	keyIds: string[];
};

function writeSecrets(path: string, secrets: Secrets): void {
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(secrets, null, "\t")}\n`, { mode: 0o600 });
	chmodSync(tmp, 0o600);
	renameSync(tmp, path);
}

function loadSecrets(path: string): Secrets {
	if (existsSync(path)) {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Secrets;
		if (parsed.version === 1 && parsed.muxPrivateKeyPem) return parsed;
	}
	const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
	const secrets: Secrets = {
		version: 1,
		s3AccessKeyId: `local${randomBytes(8).toString("hex")}`,
		s3SecretAccessKey: randomBytes(32).toString("base64url"),
		webhookSecret: randomBytes(32).toString("hex"),
		muxKid: `local-${randomBytes(6).toString("hex")}`,
		muxPrivateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
		muxPublicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
		keyIds: [],
	};
	writeSecrets(path, secrets);
	return secrets;
}

// ---------------------------------------------------------------------------

async function main(): Promise<void> {
	const init = await waitForInit();
	mkdirSync(init.dataDir, { recursive: true, mode: 0o700 });
	const secretsPath = join(init.dataDir, "secrets.json");
	const secrets = loadSecrets(secretsPath);

	const [{ default: migrations }, { default: wrangler }] = await Promise.all([
		import("virtual:kinema-migrations"),
		import("virtual:kinema-wrangler"),
	]);
	const sqlite = new DatabaseSync(join(init.dataDir, "kinema.sqlite"));
	sqlite.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
	const applied = applyMigrations(sqlite, migrations);
	if (applied.length) log("info", "applied migrations", applied);

	const store = new R2Store(join(init.dataDir, "r2"));

	// Listen first: the env needs the port (R2_ENDPOINT); requests wait for the handler.
	let handle: (request: Request) => Promise<Response> = async () =>
		new Response("starting", { status: 503, headers: { "retry-after": "1" } });
	const server = await startLocalServer({
		port: init.port,
		handle: (request) => handle(request),
		onError: (error) => log("error", "request failed", error),
	});
	const s3Base = `${server.origin}/_s3`;

	// The Worker is evaluated only now, after the polyfills.
	const workerModule = (await import("kinema-worker/index.ts")) as unknown as Record<string, unknown> & {
		default: {
			fetch(request: Request, env: unknown, ctx: unknown): Response | Promise<Response>;
			queue(batch: unknown, env: unknown, ctx: unknown): Promise<void>;
			scheduled(controller: unknown, env: unknown, ctx: unknown): Promise<void>;
		};
	};
	const worker = workerModule.default;

	const pending = new Set<Promise<unknown>>();
	const executionContext = () => ({
		waitUntil(promise: Promise<unknown>) {
			const tracked = promise.catch((error) => log("error", "waitUntil task failed", error));
			pending.add(tracked);
			void tracked.finally(() => pending.delete(tracked));
		},
		passThroughOnException() {},
		props: {},
	});

	const parts = createLocalEnv({
		wrangler,
		db: new D1Shim(sqlite),
		bucket: store.binding,
		workerModule,
		vars: {
			CLOUDFLARE_ACCOUNT_ID: "local",
			R2_ACCESS_KEY_ID: secrets.s3AccessKeyId,
			R2_SECRET_ACCESS_KEY: secrets.s3SecretAccessKey,
			R2_ENDPOINT: s3Base,
			R2_BUCKET_NAME: BUCKET_NAME,
			MUX_TOKEN_ID: "local",
			MUX_TOKEN_SECRET: "local",
			MUX_SIGNING_KEY: secrets.muxKid,
			MUX_PRIVATE_KEY: secrets.muxPrivateKeyPem,
			MUX_WEBHOOK_SECRET: secrets.webhookSecret,
			// No Access locally: every caller presents a local API key.
			ACCESS_TEAM_DOMAIN: "",
			ACCESS_AUD: "",
			DEV_ACCESS_EMAIL: "",
			ADMIN_EMAILS: init.localEmail,
			TEST_CLIP_PATH: "",
			// QC runs only against an external qc-runner (the container binding has no local equivalent).
			...(process.env.QC_RUNNER_URL ? { QC_RUNNER_URL: process.env.QC_RUNNER_URL } : {}),
		},
		consumeQueue: (batch, env) => worker.queue(batch, env, executionContext()),
		onError: (scope, error) => log("error", `${scope} failed`, error),
	});
	const { env } = parts;
	const workerFetch = async (request: Request) => await worker.fetch(request, env, executionContext());

	const s3 = createS3Handler({
		store,
		bucket: BUCKET_NAME,
		accessKeyId: secrets.s3AccessKeyId,
		secretAccessKey: secrets.s3SecretAccessKey,
		basePath: "/_s3",
		allowedOrigins: KINEMA_ORIGINS,
	});
	const mux = new MuxEmulator({
		dataDir: join(init.dataDir, "mux"),
		tools: init.tools,
		signingKey: { kid: secrets.muxKid, publicKeyPem: secrets.muxPublicKeyPem },
		webhookSecret: secrets.webhookSecret,
		resolveInput: async (raw) => {
			const url = URL.parse(raw);
			const prefix = `/_s3/${BUCKET_NAME}/`;
			if (!url || url.origin !== server.origin || !url.pathname.startsWith(prefix)) return null;
			const key = url.pathname.slice(prefix.length).split("/").map(decodeURIComponent).join("/");
			const located = store.locate(key);
			return located ? { path: located.path, sizeBytes: located.size } : null;
		},
		deliverWebhook: (request) => workerFetch(request),
		log,
	});
	const restoreFetch = installFetchInterceptor([
		{ matches: (u) => u.hostname === "api.mux.com", handle: (r) => mux.handleApi(r) },
		{ matches: (u) => u.hostname === "image.mux.com", handle: (r, u) => mux.handleImage(r, u.pathname) },
		{ matches: (u) => u.hostname === "stream.mux.com", handle: (r, u) => mux.handleStream(r, u.pathname) },
		{ matches: (u) => u.origin === server.origin && u.pathname.startsWith("/_s3/"), handle: (r) => s3(r) },
	]);

	// --- Identity: the local user, the default team and this launch's two keys.
	const { getDb } = await import("kinema-worker/db/client.ts");
	const { upsertUser } = await import("kinema-worker/auth.ts");
	const { ensureDefaultTeam } = await import("kinema-worker/bootstrap.ts");
	const keySecret = await import("kinema-worker/api/key-secret.ts");
	const { SCOPES } = await import("kinema-shared/api.ts");
	const db = getDb(env);
	await ensureDefaultTeam(db);
	const user = await upsertUser(db, env, init.localEmail);
	const now = Date.now();
	if (secrets.keyIds.length) {
		const placeholders = secrets.keyIds.map(() => "?").join(",");
		sqlite
			.prepare(`UPDATE api_keys SET revoked_at = ? WHERE revoked_at IS NULL AND id IN (${placeholders})`)
			.run(now, ...secrets.keyIds);
	}
	const createKey = async (name: string) => {
		const keyId = keySecret.newKeyId();
		const secret = keySecret.newSecret();
		sqlite
			.prepare(
				"INSERT INTO api_keys (id, secret_hash, hint, name, user_id, scopes, rate_limit_per_minute, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
				keyId,
				await keySecret.hashSecret(secret),
				keySecret.secretHint(secret),
				name,
				user.id,
				JSON.stringify([...SCOPES]),
				600,
				now,
			);
		return { keyId, token: keySecret.formatToken(keyId, secret) };
	};
	const windowKey = await createKey(WINDOW_KEY_NAME);
	const agentKey = await createKey(AGENT_KEY_NAME);
	writeSecrets(secretsPath, { ...secrets, keyIds: [windowKey.keyId, agentKey.keyId] });

	// --- In-process API calls as a given key.
	const apiAs =
		(token: string) =>
		async <T = unknown>(
			method: string,
			path: string,
			body?: unknown,
		): Promise<{ status: number; data: T }> => {
			const response = await workerFetch(
				new Request(`${server.origin}/api${path}`, {
					method,
					headers: {
						authorization: `Bearer ${token}`,
						"content-type": "application/json",
						"cf-connecting-ip": "127.0.0.1",
						"user-agent": "kinema-desktop",
					},
					body: body === undefined ? undefined : JSON.stringify(body),
				}),
			);
			const text = await response.text();
			let data: unknown = text;
			try {
				data = text ? JSON.parse(text) : null;
			} catch {
				// non-JSON body (e.g. a transcript); keep the text
			}
			return { status: response.status, data: data as T };
		};
	const callers = new Map<string, Caller>([
		[windowKey.token, { token: windowKey.token, window: true, api: apiAs(windowKey.token) }],
		[agentKey.token, { token: agentKey.token, window: false, api: apiAs(agentKey.token) }],
	]);

	// --- Workspaces.
	const indexer = new WorkspaceIndexer({
		dataDir: join(init.dataDir, "index"),
		api: apiAs(windowKey.token) as never,
		linkUpload: (uploadId, file) => store.linkMultipart(uploadId, file),
		log,
	});
	let changeTimer: ReturnType<typeof setTimeout> | null = null;
	const announceWorkspaces = () => {
		if (changeTimer) return;
		changeTimer = setTimeout(() => {
			changeTimer = null;
			send({ type: "workspaces-changed", workspaces: indexer.list() as LocalWorkspace[] });
		}, 300);
	};
	indexer.onIndexed(announceWorkspaces);
	const syncWorkspaces = async (wanted: HostWorkspace[]) => {
		const open = new Set(
			indexer
				.list()
				.filter((w) => w.watching)
				.map((w) => w.id),
		);
		for (const ws of wanted) {
			if (open.has(ws.id)) continue;
			try {
				await indexer.open(ws);
			} catch (error) {
				log("error", `couldn't open workspace ${ws.root}`, error);
			}
		}
		for (const id of open) if (!wanted.some((w) => w.id === id)) await indexer.close(id);
		announceWorkspaces();
	};
	listeners.push((message) => {
		if (message.type === "workspaces") void syncWorkspaces(message.workspaces);
		if (message.type === "shutdown") void shutdown();
	});

	// --- Desktop routes and the request router.
	const windowPlayback = async (videoId: string, caller: Caller): Promise<LocalPlaybackUrl | null> => {
		const session = await caller.api<{ playbackId?: string }>(
			"GET",
			`/videos/${encodeURIComponent(videoId)}/playback`,
		);
		if (session.status !== 200 || !session.data.playbackId) {
			log("warn", `no playback session for ${videoId}`, { status: session.status, data: session.data });
			return null;
		}
		const local = await mux.playback(session.data.playbackId);
		if (!local) {
			log("warn", `the Mux emulator has no playable asset for ${videoId}`);
			return null;
		}
		if (local.mode === "direct") {
			const url = await rpc<string>({
				method: "issueMediaToken",
				params: { path: local.path, directory: false },
			});
			return { mode: "direct", url, mimeType: local.mimeType };
		}
		const base = await rpc<string>({
			method: "issueMediaToken",
			params: { path: local.dir, directory: true },
		});
		const name = local.playlist.split("/").pop() ?? "index.m3u8";
		return { mode: "hls", url: `${base}/${encodeURIComponent(name)}`, mimeType: local.mimeType };
	};

	const deps: LocalRoutesDeps = {
		callerFor: (token) => callers.get(token) ?? null,
		workspaces: () => indexer.list() as LocalWorkspace[],
		lookupVideo: (videoId) => indexer.lookupVideo(videoId) as LocalVideo | null,
		lookupPath: (absPath) => indexer.lookupPath(absPath) as LocalVideo | null,
		openWorkspace: async (path) => {
			const ws = await rpc<HostWorkspace>({ method: "openWorkspace", params: { path } });
			await indexer.open(ws);
			announceWorkspaces();
			const summary = indexer.list().find((w) => w.id === ws.id);
			if (!summary) throw new Error("workspace did not open");
			return summary as LocalWorkspace;
		},
		closeWorkspace: async (id) => {
			await rpc({ method: "closeWorkspace", params: { id } });
			await indexer.close(id);
			announceWorkspaces();
		},
		present: async (event: PresenterEvent) => {
			if (!parentPort) return { delivered: false, listeners: 0 };
			return await rpc<{ delivered: boolean; listeners: number }>({ method: "present", params: event });
		},
		playback: async (videoId, caller) => {
			if (!caller.window) return null;
			try {
				return await windowPlayback(videoId, caller);
			} catch (error) {
				log("warn", `no local playback for ${videoId}`, error);
				return null;
			}
		},
		status: () => ({
			app: "kinema-desktop",
			version: init.appVersion,
			origin: server.origin,
			pid: process.pid,
			tools: { ffmpeg: !!init.tools.ffmpeg, ffprobe: !!init.tools.ffprobe, whisper: !!init.tools.whisper },
			workspaces: indexer.list().length,
		}),
	};
	const localRoutes = createLocalRoutes(deps);
	const muxBaseFor = (request: Request) => {
		const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization")?.trim() ?? "")?.[1];
		return token && callers.get(token)?.window ? WINDOW_MUX_BASE : `${server.origin}/_mux`;
	};

	handle = async (request) => {
		const url = new URL(request.url);
		const path = url.pathname;
		if (path.startsWith("/_s3/")) return await s3(request);
		if (path.startsWith("/_mux/image/"))
			return await mux.handleImage(request, path.slice("/_mux/image".length));
		if (path.startsWith("/_mux/stream/"))
			return await mux.handleStream(request, path.slice("/_mux/stream".length));
		if (path === "/api/local" || path.startsWith("/api/local/")) return await localRoutes.fetch(request);
		const muxBase = muxBaseFor(request);
		if (path === "/mcp") {
			const response = await handleMcp(request, { deps, forward: workerFetch });
			return await rewriteResponse(response, muxBase);
		}
		return await rewriteResponse(await workerFetch(request), muxBase);
	};

	const stopCron = startCron(wrangler.triggers?.crons ?? [], (cron, scheduledTime) => {
		const controller = { cron, scheduledTime, type: "scheduled", noRetry() {} };
		void worker
			.scheduled(controller, env, executionContext())
			.catch((error) => log("error", `cron ${cron} failed`, error));
	});

	let shuttingDown = false;
	async function shutdown(): Promise<void> {
		if (shuttingDown) return;
		shuttingDown = true;
		stopCron();
		await indexer.closeAll().catch(() => undefined);
		await server.close();
		await Promise.race([Promise.allSettled([...pending]), new Promise((r) => setTimeout(r, 3000))]);
		parts.close();
		await mux.close().catch(() => undefined);
		restoreFetch();
		store.close();
		sqlite.close();
		process.exit(0);
	}
	process.on("SIGTERM", () => void shutdown());

	send({
		type: "ready",
		port: server.port,
		agentToken: agentKey.token,
		windowToken: windowKey.token,
		bootMs: Math.round(performance.now() - bootStarted),
		mediaRoots: [join(init.dataDir, "mux"), join(init.dataDir, "r2")],
	});
	log("info", `local host ready on ${server.origin}`);
	// Indexing runs after ready: a big workspace must not hold up the window.
	void syncWorkspaces(init.workspaces);
}

main().catch((error) => {
	send({
		type: "fatal",
		message: error instanceof Error ? `${error.message}\n${error.stack}` : String(error),
	});
	process.exit(1);
});
