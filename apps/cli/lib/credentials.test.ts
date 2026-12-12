import { describe, expect, test } from "bun:test";
import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_SERVER, AuthError } from "./api.ts";
import {
	fileStore,
	type KeyStore,
	keychainStore,
	keyServerFor,
	type RunResult,
	readLocalApi,
	resolveCredentials,
} from "./credentials.ts";

const KEY = "knm_abc123_s3cr3t-XY_z";
const OTHER = "knm_def456_another_secret";

/** A Keychain double: records every `security` call and keeps items in memory. */
function fakeSecurity() {
	const items = new Map<string, string>();
	const calls: { cmd: string[]; stdin?: string }[] = [];
	const run = async (cmd: string[], stdin?: string): Promise<RunResult> => {
		calls.push({ cmd, stdin });
		const account = (args: string[]) => args[args.indexOf("-a") + 1] ?? "";
		if (cmd[1] === "-i") {
			const args = (stdin ?? "").trim().split(/\s+/);
			items.set(account(args), args[args.indexOf("-w") + 1] ?? "");
			return { code: 0, stdout: "", stderr: "" };
		}
		const acct = account(cmd);
		if (cmd[1] === "find-generic-password") {
			const value = items.get(acct);
			return value
				? { code: 0, stdout: `${value}\n`, stderr: "" }
				: { code: 44, stdout: "", stderr: "not found" };
		}
		if (cmd[1] === "delete-generic-password") {
			return items.delete(acct) ? { code: 0, stdout: "", stderr: "" } : { code: 44, stdout: "", stderr: "" };
		}
		return { code: 1, stdout: "", stderr: "unexpected" };
	};
	return { items, calls, store: keychainStore(run) };
}

function memoryStore(keys: Record<string, string> = {}): KeyStore {
	return {
		kind: "keychain",
		get: async (server) => keys[server] ?? null,
		set: async (server, key) => {
			keys[server] = key;
		},
		delete: async (server) => delete keys[server],
	};
}

const headers = async (c: { auth: { headers(): Promise<Record<string, string>> } }) => c.auth.headers();

describe("credential precedence", () => {
	test("KINEMA_API_KEY wins over a stored key, and defaults the server to the API host", async () => {
		const creds = await resolveCredentials({
			env: { KINEMA_API_KEY: KEY },
			config: { apiServer: API_SERVER, server: "https://kinema.example.com" },
			store: memoryStore({ [API_SERVER]: OTHER }),
			interactive: false,
		});
		expect(creds.server).toBe(API_SERVER);
		expect(creds.keySource).toBe("env");
		expect(await headers(creds)).toEqual({ authorization: `Bearer ${KEY}` });
	});

	test("an explicit server is used with the env key", async () => {
		const creds = await resolveCredentials({
			flagServer: "http://localhost:8787/whatever",
			env: { KINEMA_API_KEY: KEY },
			config: {},
			store: memoryStore(),
			interactive: false,
		});
		expect(creds.server).toBe("http://localhost:8787");
		expect(creds.auth.via).toBe("api_key");
	});

	test("the stored key comes next, for the server it was stored under", async () => {
		const creds = await resolveCredentials({
			env: {},
			config: { server: "https://kinema.example.com" },
			store: memoryStore({ [API_SERVER]: KEY }),
			interactive: false,
		});
		expect(creds).toMatchObject({ server: API_SERVER, keySource: "keychain", key: KEY });
		expect(await headers(creds)).toEqual({ authorization: `Bearer ${KEY}` });

		const staging = await resolveCredentials({
			env: {},
			config: { apiServer: "https://staging-api.example.com" },
			store: memoryStore({ "https://staging-api.example.com": OTHER }),
			interactive: false,
		});
		expect(staging).toMatchObject({ server: "https://staging-api.example.com", key: OTHER });
	});

	test("KINEMA_SERVER selects which stored key, and falls through to Access when it has none", async () => {
		const creds = await resolveCredentials({
			env: { KINEMA_SERVER: "https://kinema.example.com" },
			config: {},
			store: memoryStore({ [API_SERVER]: KEY }),
			interactive: false,
		});
		expect(creds.server).toBe("https://kinema.example.com");
		expect(creds.auth.via).toBe("access");
		expect(creds.keySource).toBeNull();
	});

	test("without a key: Cloudflare Access for a remote server, nothing for localhost", async () => {
		const remote = await resolveCredentials({
			env: {},
			config: { server: "https://kinema.example.com" },
			store: memoryStore(),
			interactive: false,
		});
		expect(remote.auth.via).toBe("access");
		const local = await resolveCredentials({ env: {}, config: {}, store: memoryStore(), interactive: false });
		expect(local.server).toBe("http://localhost:5296");
		expect(local.auth.via).toBe("none");
		expect(await headers(local)).toEqual({});
	});

	test("the installed binary has no localhost fallback: nothing configured is 'not signed in'", async () => {
		const attempt = resolveCredentials({
			env: {},
			config: {},
			store: memoryStore(),
			interactive: false,
			fallbackServer: null,
		});
		await expect(attempt).rejects.toMatchObject({ code: "not_signed_in" });
		const configured = await resolveCredentials({
			env: {},
			config: { server: "https://kinema.example.com" },
			store: memoryStore(),
			interactive: false,
			fallbackServer: null,
		});
		expect(configured.auth.via).toBe("access");
	});

	test("a malformed KINEMA_API_KEY is an auth error, not silently ignored", async () => {
		const attempt = resolveCredentials({
			env: { KINEMA_API_KEY: "sk-not-ours" },
			config: {},
			store: memoryStore(),
			interactive: false,
		});
		await expect(attempt).rejects.toBeInstanceOf(AuthError);
	});

	test("login/logout act on --server, then KINEMA_SERVER, then the stored key's server", () => {
		expect(keyServerFor("https://a.example.com/x", {}, {})).toBe("https://a.example.com");
		expect(keyServerFor(undefined, {}, { KINEMA_SERVER: "https://b.example.com" })).toBe(
			"https://b.example.com",
		);
		expect(keyServerFor(undefined, { apiServer: "https://c.example.com" }, {})).toBe("https://c.example.com");
		expect(keyServerFor(undefined, {}, {})).toBe(API_SERVER);
	});
});

describe("--local: Kinema Desktop's local API", () => {
	const LOCAL_TOKEN = "knm_loc123_local-token";
	function localJson(body: Record<string, unknown>): string {
		const path = join(mkdtempSync(join(tmpdir(), "kinema-local-")), "local.json");
		writeFileSync(path, JSON.stringify(body));
		return path;
	}
	const live = () =>
		localJson({ version: 1, url: "http://127.0.0.1:53817/", token: LOCAL_TOKEN, pid: process.pid });

	test("--local uses the running app's url and token, over KINEMA_API_KEY and stored keys", async () => {
		const creds = await resolveCredentials({
			local: true,
			env: { KINEMA_LOCAL_JSON: live(), KINEMA_API_KEY: KEY, KINEMA_SERVER: API_SERVER },
			config: {},
			store: memoryStore({ [API_SERVER]: OTHER }),
			interactive: false,
		});
		expect(creds).toMatchObject({ server: "http://127.0.0.1:53817", keySource: "local", key: LOCAL_TOKEN });
		expect(await headers(creds)).toEqual({ authorization: `Bearer ${LOCAL_TOKEN}` });
	});

	test("KINEMA_LOCAL=1 is the same as --local", async () => {
		const creds = await resolveCredentials({
			env: { KINEMA_LOCAL_JSON: live(), KINEMA_LOCAL: "1" },
			config: {},
			store: memoryStore(),
			interactive: false,
		});
		expect(creds.keySource).toBe("local");
	});

	test("no file, a dead pid, or a bad token: desktop_not_running", async () => {
		const dead = localJson({ url: "http://127.0.0.1:1", token: LOCAL_TOKEN, pid: 2 ** 22 + 12345 });
		const bad = localJson({ url: "http://127.0.0.1:1", token: "nope", pid: process.pid });
		for (const path of [join(tmpdir(), "kinema-no-such", "local.json"), dead, bad]) {
			const run = resolveCredentials({
				local: true,
				env: { KINEMA_LOCAL_JSON: path },
				config: {},
				store: memoryStore(),
				interactive: false,
			});
			await expect(run).rejects.toMatchObject({ code: "desktop_not_running" });
			expect(readLocalApi({ KINEMA_LOCAL_JSON: path })).toBeNull();
		}
	});

	test("--local with --server is a usage error", async () => {
		const run = resolveCredentials({
			local: true,
			flagServer: API_SERVER,
			env: { KINEMA_LOCAL_JSON: live() },
			config: {},
			store: memoryStore(),
			interactive: false,
		});
		await expect(run).rejects.toThrow("--local and --server");
	});

	test("a server that is the local url gets its token without --local (resume of a local upload)", async () => {
		const creds = await resolveCredentials({
			flagServer: "http://127.0.0.1:53817",
			env: { KINEMA_LOCAL_JSON: live() },
			config: {},
			store: memoryStore(),
			interactive: false,
		});
		expect(creds).toMatchObject({ keySource: "local", key: LOCAL_TOKEN });
		const other = await resolveCredentials({
			flagServer: "http://127.0.0.1:8787",
			env: { KINEMA_LOCAL_JSON: live() },
			config: {},
			store: memoryStore(),
			interactive: false,
		});
		expect(other.keySource).toBeNull();
	});
});

describe("macOS Keychain", () => {
	test("stores through `security -i` so the secret never appears in argv", async () => {
		const fake = fakeSecurity();
		await fake.store.set(API_SERVER, KEY);
		const call = fake.calls[0];
		expect(call?.cmd).toEqual(["security", "-i"]);
		expect(call?.cmd.join(" ")).not.toContain(KEY);
		expect(call?.stdin).toBe(
			`add-generic-password -U -s kinema -a ${API_SERVER} -l "Kinema API key" -w ${KEY}\n`,
		);
	});

	test("reads with find-generic-password -w and maps 'not found' to null", async () => {
		const fake = fakeSecurity();
		expect(await fake.store.get(API_SERVER)).toBeNull();
		fake.items.set(API_SERVER, KEY);
		expect(await fake.store.get(API_SERVER)).toBe(KEY);
		expect(fake.calls.at(-1)?.cmd).toEqual([
			"security",
			"find-generic-password",
			"-s",
			"kinema",
			"-a",
			API_SERVER,
			"-w",
		]);
	});

	test("deletes, reporting whether there was anything to delete", async () => {
		const fake = fakeSecurity();
		fake.items.set(API_SERVER, KEY);
		expect(await fake.store.delete(API_SERVER)).toBe(true);
		expect(await fake.store.delete(API_SERVER)).toBe(false);
		expect(fake.calls.at(-1)?.cmd).toEqual([
			"security",
			"delete-generic-password",
			"-s",
			"kinema",
			"-a",
			API_SERVER,
		]);
	});

	test("refuses to store anything that isn't a key (it would be pasted into security's input)", async () => {
		const fake = fakeSecurity();
		await expect(fake.store.set(API_SERVER, "knm_a_b -w evil\nadd-generic-password")).rejects.toThrow(
			"not a Kinema API key",
		);
		expect(fake.calls).toHaveLength(0);
	});

	test("a failing security command is an error, not a missing key", async () => {
		const store = keychainStore(async () => ({
			code: 51,
			stdout: "",
			stderr: "user interaction is not allowed",
		}));
		await expect(store.get(API_SERVER)).rejects.toThrow("user interaction is not allowed");
	});
});

describe("credentials file (non-macOS)", () => {
	test("is private and keyed by server", async () => {
		const path = join(mkdtempSync(join(tmpdir(), "kinema-creds-")), "credentials.json");
		const store = fileStore(path);
		await store.set(API_SERVER, KEY);
		await store.set("https://other.example.com", OTHER);
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(await store.get(API_SERVER)).toBe(KEY);
		expect(await store.delete(API_SERVER)).toBe(true);
		expect(await store.get(API_SERVER)).toBeNull();
		expect(await store.get("https://other.example.com")).toBe(OTHER);
		expect(await store.delete(API_SERVER)).toBe(false);
	});
});
