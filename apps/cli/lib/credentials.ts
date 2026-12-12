// Where the CLI's credentials come from, in priority order:
//
// 1. KINEMA_API_KEY in the environment;
// 2. a key stored by `kinema login --key`: the macOS Keychain (generic
//    password, service "kinema", account = the server), or on other systems
//    ~/.kinema/credentials.json (mode 600);
// 3. Cloudflare Access through cloudflared (a localhost server needs nothing).
//
// --local (or KINEMA_LOCAL=1) skips all of that and uses Kinema Desktop's
// local API: the url and per-launch token in ~/.kinema/local.json. A server
// that is that url (a saved upload, `resume`) gets the token too.
//
// With a key and no explicit server, the server is the public API host,
// API_SERVER. The secret never goes on a command line: `security` gets it on
// stdin (`security -i`), so it does not show up in `ps` or shell history.

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	API_SERVER,
	type Auth,
	AuthError,
	accessAuth,
	bearerAuth,
	DEFAULT_SERVER,
	isLocalServer,
	noAuth,
	normalizeServer,
} from "./api.ts";
import { UsageError } from "./errors.ts";
import { type Config, kinemaHome } from "./state.ts";

export const KEYCHAIN_SERVICE = "kinema";

/** `knm_` and the secret (keys made before Kinema moved keys to Better Auth: `knm_<keyId>_<secret>`). */
export const KEY_PATTERN = /^knm_[A-Za-z0-9_-]+$/;

export function isApiKey(value: string): boolean {
	return KEY_PATTERN.test(value);
}

// ---------------------------------------------------------------------------
// Key stores

export type RunResult = { code: number; stdout: string; stderr: string };
/** Runs a command with optional stdin. Injectable so tests never touch the real Keychain. */
export type Runner = (cmd: string[], stdin?: string) => Promise<RunResult>;

export const spawnRunner: Runner = async (cmd, stdin) => {
	const proc = Bun.spawn(cmd, {
		stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { code, stdout, stderr };
};

export type KeyStore = {
	readonly kind: "keychain" | "file";
	get(server: string): Promise<string | null>;
	set(server: string, key: string): Promise<void>;
	/** True if there was a key to remove. */
	delete(server: string): Promise<boolean>;
};

/** `security` exits 44 when the item does not exist. */
const NOT_FOUND = 44;

export function keychainStore(run: Runner = spawnRunner): KeyStore {
	return {
		kind: "keychain",
		async get(server) {
			const res = await run([
				"security",
				"find-generic-password",
				"-s",
				KEYCHAIN_SERVICE,
				"-a",
				server,
				"-w",
			]);
			if (res.code === NOT_FOUND) return null;
			if (res.code !== 0) throw new Error(`reading the key from the Keychain failed: ${res.stderr.trim()}`);
			const key = res.stdout.trim();
			return key || null;
		},
		async set(server, key) {
			// Both values are checked, so they need no quoting in security's
			// interactive syntax; the secret travels on stdin, not in argv.
			if (!isApiKey(key)) throw new Error("not a Kinema API key");
			if (/\s|"|'/.test(server)) throw new Error(`unexpected server ${server}`);
			const res = await run(
				["security", "-i"],
				`add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${server} -l "Kinema API key" -w ${key}\n`,
			);
			if (res.code !== 0 || /error|could not/i.test(res.stderr)) {
				throw new Error(`saving the key to the Keychain failed: ${res.stderr.trim() || `exit ${res.code}`}`);
			}
		},
		async delete(server) {
			const res = await run(["security", "delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", server]);
			if (res.code === NOT_FOUND) return false;
			if (res.code !== 0) throw new Error(`removing the key from the Keychain failed: ${res.stderr.trim()}`);
			return true;
		},
	};
}

export function credentialsPath(): string {
	return join(kinemaHome(), "credentials.json");
}

/** ~/.kinema/credentials.json, `{ "<server>": "<key>" }`, mode 600. */
export function fileStore(path: string = credentialsPath()): KeyStore {
	const read = (): Record<string, string> =>
		existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, string>) : {};
	const write = (keys: Record<string, string>) => {
		mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
		const tmp = `${path}.${process.pid}.tmp`;
		writeFileSync(tmp, `${JSON.stringify(keys, null, "\t")}\n`, { mode: 0o600 });
		chmodSync(tmp, 0o600);
		renameSync(tmp, path);
	};
	return {
		kind: "file",
		async get(server) {
			return read()[server] ?? null;
		},
		async set(server, key) {
			write({ ...read(), [server]: key });
		},
		async delete(server) {
			const keys = read();
			if (!(server in keys)) return false;
			delete keys[server];
			write(keys);
			return true;
		},
	};
}

/** The Keychain on macOS, the file elsewhere. KINEMA_KEYSTORE=file forces the file (tests, CI). */
export function defaultKeyStore(env: NodeJS.ProcessEnv = process.env): KeyStore {
	if (env.KINEMA_KEYSTORE === "file" || process.platform !== "darwin") return fileStore();
	return keychainStore();
}

// ---------------------------------------------------------------------------
// Resolution

export type KeySource = "env" | "keychain" | "file" | "local";

/** Kinema Desktop's local API, from the file it writes while running (apps/desktop/src/main/local-json.ts). */
export type LocalApi = { url: string; token: string };

export function localJsonPath(env: NodeJS.ProcessEnv = process.env): string {
	return env.KINEMA_LOCAL_JSON ?? join(env.HOME ?? homedir(), ".kinema", "local.json");
}

function pidAlive(pid: unknown): boolean {
	if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** The running app's local API; null when there's no file, it's unreadable, or its app has quit. */
export function readLocalApi(env: NodeJS.ProcessEnv = process.env): LocalApi | null {
	let parsed: { url?: unknown; token?: unknown; pid?: unknown };
	try {
		parsed = JSON.parse(readFileSync(localJsonPath(env), "utf8"));
	} catch {
		return null;
	}
	if (typeof parsed.url !== "string" || typeof parsed.token !== "string" || !isApiKey(parsed.token))
		return null;
	if (!pidAlive(parsed.pid)) return null;
	return { url: normalizeServer(parsed.url), token: parsed.token };
}

function localCredentials(local: LocalApi): Credentials {
	return { server: local.url, auth: bearerAuth(local.token), keySource: "local", key: local.token };
}

export type Credentials = {
	server: string;
	auth: Auth;
	/** Where the key came from; null without a key. */
	keySource: KeySource | null;
	/** The key itself, for `mcp-config --include-secret` and rotation. Never print it otherwise. */
	key: string | null;
};

export type ResolveOptions = {
	/** --server. */
	flagServer?: string;
	/** --local: Kinema Desktop's local API. */
	local?: boolean;
	env?: NodeJS.ProcessEnv;
	config: Config;
	store: KeyStore;
	interactive: boolean;
	/**
	 * Server when nothing names one: localhost (the dev Worker) when run from
	 * source; null for the installed binary, which then reports "not signed in".
	 */
	fallbackServer?: string | null;
};

export async function resolveCredentials(opts: ResolveOptions): Promise<Credentials> {
	const env = opts.env ?? process.env;
	if (opts.local || env.KINEMA_LOCAL === "1") {
		if (opts.flagServer) throw new UsageError("--local and --server name different servers; pass one");
		const local = readLocalApi(env);
		if (!local) {
			throw new AuthError(
				`Kinema Desktop isn't running (no live ${localJsonPath(env)})`,
				"desktop_not_running",
				"open Kinema Desktop, then run this again",
			);
		}
		return localCredentials(local);
	}
	const explicit = opts.flagServer ?? env.KINEMA_SERVER;
	const explicitServer = explicit ? normalizeServer(explicit) : undefined;

	const envKey = env.KINEMA_API_KEY?.trim();
	if (envKey) {
		if (!isApiKey(envKey)) {
			throw new AuthError(
				"KINEMA_API_KEY is set but is not a Kinema API key (knm_…)",
				"invalid_api_key",
				"check the value, or unset it to use the stored key or Cloudflare Access",
			);
		}
		const server = explicitServer ?? API_SERVER;
		return { server, auth: bearerAuth(envKey), keySource: "env", key: envKey };
	}

	const keyServer =
		explicitServer ?? (opts.config.apiServer ? normalizeServer(opts.config.apiServer) : API_SERVER);
	const stored = await opts.store.get(keyServer);
	if (stored) return { server: keyServer, auth: bearerAuth(stored), keySource: opts.store.kind, key: stored };
	if (explicitServer && isLocalServer(explicitServer)) {
		const local = readLocalApi(env);
		if (local?.url === explicitServer) return localCredentials(local);
	}

	const fallback = opts.fallbackServer === undefined ? DEFAULT_SERVER : opts.fallbackServer;
	const configured = explicitServer ?? opts.config.server ?? fallback;
	if (!configured) {
		throw new AuthError(
			"not signed in: no API key",
			"not_signed_in",
			"set KINEMA_API_KEY, or store a key with: kinema login --key (Cloudflare Access users: kinema login --server <url>)",
		);
	}
	const server = normalizeServer(configured);
	const auth = isLocalServer(server) ? noAuth : accessAuth(server, { interactive: opts.interactive });
	return { server, auth, keySource: null, key: null };
}

/** Where `login --key` and `logout` act: --server, KINEMA_SERVER, the server of the stored key, then API_SERVER. */
export function keyServerFor(flagServer: string | undefined, config: Config, env = process.env): string {
	return normalizeServer(flagServer ?? env.KINEMA_SERVER ?? config.apiServer ?? API_SERVER);
}

// ---------------------------------------------------------------------------
// Reading a key without echo

/** The key from stdin when piped; otherwise a prompt that doesn't echo. */
export async function readKey(): Promise<string> {
	const raw = process.stdin.isTTY ? await promptHidden("Kinema API key: ") : await Bun.stdin.text();
	// Strip bracketed-paste markers and whitespace a terminal or pipe may add.
	return raw.replace(new RegExp(`${String.fromCharCode(27)}\\[20[01]~`, "g"), "").trim();
}

function promptHidden(prompt: string): Promise<string> {
	process.stderr.write(prompt);
	const stdin = process.stdin;
	stdin.setRawMode(true);
	stdin.resume();
	return new Promise((resolve, reject) => {
		let value = "";
		const done = (error?: Error) => {
			stdin.off("data", onData);
			stdin.setRawMode(false);
			stdin.pause();
			process.stderr.write("\n");
			if (error) reject(error);
			else resolve(value);
		};
		const onData = (data: Buffer | string) => {
			for (const ch of data.toString()) {
				if (ch === "\r" || ch === "\n" || ch === "\u0004") return done();
				if (ch === "\u0003") return done(new Error("cancelled"));
				if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
				else value += ch;
			}
		};
		stdin.on("data", onData);
	});
}
