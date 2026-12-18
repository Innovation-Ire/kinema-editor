// One-command self-host setup: creates (or finds) every Cloudflare resource
// Kinema needs, writes wrangler.deploy.jsonc, sets the Worker's secrets,
// creates the Mux webhook and signing key, migrates D1, builds and deploys,
// then prints the URL to open /setup and the one-time setup token.
//
//   pnpm install && pnpm run cloud:setup         (plain `pnpm setup` is pnpm's own command)
//   pnpm run cloud:setup --help                  every flag
//
// Safe to re-run: what exists is found and kept, only what is missing is
// created, and the deploy picks up code changes, so a re-run is also how a
// deployment is updated. docs/deploy.md describes each step and the manual
// equivalent. main() runs the steps in order; the resource names and the
// wrangler.deploy.jsonc settings are built in scripts/setup/config.ts.
//
// Read credentials from the environment or prompts. Run with Node so that
// a local .env.local for a different deployment is never loaded implicitly.

import { type SpawnOptions, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { AwsClient } from "aws4fetch";
import { experimental_readRawConfig, type Unstable_RawConfig } from "wrangler";
import { DEFAULT_STORAGE_POLICY } from "../shared/schemas/storage.ts";
import {
	BASE_NAME,
	deployConfig,
	fail,
	NAME_PATTERN,
	type Plan,
	type QcMode,
	resourceNames,
	SetupError,
} from "./setup/config.ts";

const ROOT = resolve(import.meta.dirname, "..");
const WRANGLER = join(ROOT, "node_modules", ".bin", "wrangler");
const BASE_CONFIG = join(ROOT, "wrangler.jsonc");
const DEPLOY_CONFIG = join(ROOT, "wrangler.deploy.jsonc");
/** First line of a generated wrangler.deploy.jsonc; setup never overwrites a file without it. */
const MARKER = "// Written by scripts/setup.ts (pnpm run setup).";
/** apps/worker/media/index/deps.ts: EMBEDDING_DIMENSIONS of @cf/google/embeddinggemma-2, compared by cosine. */
const VECTOR_DIMENSIONS = 768;
const VECTOR_METRIC = "cosine";
/** apps/worker/media/index: the VectorMetadata properties the search filters on (`t` isn't filtered). */
const VECTOR_METADATA_INDEXES = ["kind", "folderId", "videoId", "source"];
/** docs/deploy.md, R2 CORS: browser uploads PUT parts straight to R2 and read the ETag. */
const CORS_METHODS = ["GET", "PUT", "HEAD"];
/** The default policy's raw/ rule (DEFAULT_STORAGE_POLICY), which setup adds to the bucket. */
const RAW_IA =
	DEFAULT_STORAGE_POLICY.rules.find((rule) => rule.kind === "raw") ??
	fail("The default storage policy has no raw rule.");
/** Kinema's own lifecycle rule ids start with "kinema-" (apps/worker/storage/tiering.ts KINEMA_RULE_PREFIX). */
const RAW_IA_RULE = `kinema-${RAW_IA.id}`;
const RAW_IA_DAYS = RAW_IA.infrequentAccessAfterDays;
const ABORT_MULTIPART_DAYS = 7;
/** Worker secrets setup manages. */
const SECRETS = [
	"R2_ACCESS_KEY_ID",
	"R2_SECRET_ACCESS_KEY",
	"R2_ENDPOINT",
	"R2_BUCKET_NAME",
	"MUX_TOKEN_ID",
	"MUX_TOKEN_SECRET",
	"MUX_SIGNING_KEY",
	"MUX_PRIVATE_KEY",
	"MUX_WEBHOOK_SECRET",
	"SETUP_TOKEN",
] as const;
type SecretName = (typeof SECRETS)[number];

const HELP = `Usage: pnpm run cloud:setup [options]

Sets up (or updates) a self-hosted Kinema on your Cloudflare account.

Options:
  --name <name>         Deployment name: the Worker, D1 database, R2 bucket,
                        queues and Vectorize index are named after it
                        (default: the existing wrangler.deploy.jsonc's, else kinema)
  --account <id>        Cloudflare account id (default: CLOUDFLARE_ACCOUNT_ID,
                        or the only account you can use)
  --domain <hostname>   Optional custom domain on a zone in the account
                        (default: workers.dev only)
  --qc <mode>           Quality checks: off (default), image (a prebuilt
                        qc-runner image, see --qc-image) or dockerfile (builds
                        apps/qc-runner/Dockerfile; needs Docker running locally)
  --qc-image <ref>      The qc-runner image for --qc image, e.g.
                        docker.io/<user>/kinema-qc-runner:<tag>
  --team-name <name>    Name of the team created on first sign-in (default Kinema)
  --team-slug <slug>    Its URL slug (default kinema)
  --replace-secrets     Overwrite the Mux and R2 secrets already on the Worker
                        with the values from the environment or prompts
  --rotate-setup-token  Replace SETUP_TOKEN (signs everyone out)
  --force               Adopt an existing Worker of that name, or replace a
                        wrangler.deploy.jsonc that setup didn't write
  -y, --yes             Don't prompt; fail if something required is missing
  -h, --help            Show this help

Environment (read instead of prompting):
  MUX_TOKEN_ID, MUX_TOKEN_SECRET     Mux access token (Video read + write; System
                                     write lets setup create the webhook and signing key)
  MUX_SIGNING_KEY, MUX_PRIVATE_KEY   Optional: an existing Mux signing key
  R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY
                                     R2 S3 credentials (Object Read & Write on the bucket)
`;

// ---------------------------------------------------------------------------
// Output and prompts

const out = (line = "") => process.stdout.write(`${line}\n`);
const step = (title: string) => out(`\n==> ${title}`);
const info = (line: string) => out(`    ${line}`);
const warn = (line: string) => out(`    ! ${line}`);

let interactive = false;

async function ask(question: string, fallback = ""): Promise<string> {
	if (!interactive) return fallback;
	process.stdout.write(`    ${question}${fallback ? ` [${fallback}]` : ""}: `);
	const line = await readLine();
	return line.trim() || fallback;
}

async function confirm(question: string): Promise<boolean> {
	if (!interactive) return false;
	return /^y(es)?$/i.test(await ask(`${question} (y/N)`));
}

function readLine(): Promise<string> {
	return new Promise((resolveLine) => {
		const stdin = process.stdin;
		let buffer = "";
		const onData = (data: Buffer | string) => {
			buffer += data.toString();
			const newline = buffer.indexOf("\n");
			if (newline === -1) return;
			stdin.off("data", onData);
			stdin.pause();
			resolveLine(buffer.slice(0, newline).replace(/\r$/, ""));
		};
		stdin.on("data", onData);
		stdin.resume();
	});
}

/** A prompt that doesn't echo, for secrets. */
function askHidden(question: string): Promise<string> {
	if (!interactive) return Promise.resolve("");
	process.stdout.write(`    ${question}: `);
	const stdin = process.stdin;
	stdin.setRawMode(true);
	return new Promise((resolveValue, reject) => {
		let value = "";
		const done = (error?: Error) => {
			stdin.off("data", onData);
			stdin.setRawMode(false);
			stdin.pause();
			process.stdout.write("\n");
			if (error) reject(error);
			// Strip bracketed-paste markers a terminal may add.
			else resolveValue(value.replace(new RegExp(`${String.fromCharCode(27)}\\[20[01]~`, "g"), "").trim());
		};
		const onData = (data: Buffer | string) => {
			for (const ch of data.toString()) {
				if (ch === "\r" || ch === "\n" || ch === "\u0004") return done();
				if (ch === "\u0003") return done(new SetupError("cancelled"));
				if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
				else value += ch;
			}
		};
		stdin.on("data", onData);
		stdin.resume();
	});
}

// ---------------------------------------------------------------------------
// Processes

/** Wrangler runs with the chosen account and, unless QC builds an image, can't reach Docker at all. */
const childEnv: NodeJS.ProcessEnv = { ...process.env, WRANGLER_SEND_METRICS: "false" };
/** Resource commands run outside the repo, so Wrangler never offers to edit wrangler.jsonc. */
const scratchDir = mkdtempSync(join(tmpdir(), "kinema-setup-"));

type RunResult = { code: number; stdout: string; stderr: string };

/** Runs a command, capturing its output. `input` goes to stdin; otherwise stdin is closed (non-interactive). */
function run(
	command: string,
	args: string[],
	options: { input?: string; cwd?: string } = {},
): Promise<RunResult> {
	return new Promise((resolveRun, reject) => {
		const child = spawn(command, args, {
			cwd: options.cwd ?? scratchDir,
			env: childEnv,
			stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout?.on("data", (d) => {
			stdout += d;
		});
		child.stderr?.on("data", (d) => {
			stderr += d;
		});
		child.on("error", reject);
		child.on("close", (code) => resolveRun({ code: code ?? 1, stdout, stderr }));
		if (options.input !== undefined) child.stdin?.end(options.input);
	});
}

/** Runs a command with its output shown. stdin is closed unless `stdin: "inherit"` (wrangler login). */
function runLive(
	command: string,
	args: string[],
	options: { cwd?: string; stdin?: "inherit" } = {},
): Promise<number> {
	return new Promise((resolveRun, reject) => {
		const spawnOptions: SpawnOptions = {
			cwd: options.cwd ?? scratchDir,
			env: childEnv,
			stdio: [options.stdin ?? "ignore", "inherit", "inherit"],
		};
		const child = spawn(command, args, spawnOptions);
		child.on("error", reject);
		child.on("close", (code) => resolveRun(code ?? 1));
	});
}

async function wrangler(args: string[], input?: string): Promise<RunResult> {
	return run(WRANGLER, args, { input });
}

async function wranglerOrFail(args: string[], what: string): Promise<void> {
	info(`$ wrangler ${args.join(" ")}`);
	const result = await wrangler(args);
	if (result.code !== 0) fail(`${what} failed:\n${strip(result.stderr || result.stdout)}`);
}

/** Wrangler's error text without colours or the log-file line. */
function strip(text: string): string {
	const esc = String.fromCharCode(27);
	return text
		.replace(new RegExp(`${esc}\\[[0-9;]*m`, "g"), "")
		.split("\n")
		.filter((line) => line.trim() && !line.includes("Logs were written to"))
		.join("\n");
}

function parseJsonOutput<T>(text: string): T {
	const start = text.search(/[[{]/);
	if (start === -1) throw new Error(`expected JSON, got: ${text.slice(0, 200)}`);
	return JSON.parse(text.slice(start)) as T;
}

// ---------------------------------------------------------------------------
// Cloudflare REST API (reads, with Wrangler's own credentials)

let accountId = "";
let cachedAuth: { headers: Record<string, string>; at: number } | null = null;

async function cfHeaders(): Promise<Record<string, string>> {
	// OAuth tokens last an hour; Wrangler refreshes them when asked again.
	if (cachedAuth && Date.now() - cachedAuth.at < 15 * 60_000) return cachedAuth.headers;
	const result = await wrangler(["auth", "token", "--json"]);
	if (result.code !== 0) fail(`Couldn't read Wrangler's credentials:\n${strip(result.stderr)}`);
	const auth = parseJsonOutput<{ type: string; token?: string; key?: string; email?: string }>(result.stdout);
	const headers: Record<string, string> = auth.token
		? { authorization: `Bearer ${auth.token}` }
		: { "x-auth-key": auth.key ?? "", "x-auth-email": auth.email ?? "" };
	cachedAuth = { headers, at: Date.now() };
	return headers;
}

type CfResponse<T> = {
	ok: boolean;
	status: number;
	result: T | null;
	errors: { code: number; message: string }[];
};

async function cf<T>(path: string): Promise<CfResponse<T>> {
	const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}${path}`, {
		headers: await cfHeaders(),
	});
	const body = (await res.json().catch(() => ({}))) as {
		success?: boolean;
		result?: T;
		errors?: { code: number; message: string }[];
	};
	return {
		ok: res.ok && body.success !== false,
		status: res.status,
		result: body.result ?? null,
		errors: body.errors ?? [],
	};
}

function cfError(response: CfResponse<unknown>): string {
	return response.errors.map((e) => `${e.message} [${e.code}]`).join("; ") || `HTTP ${response.status}`;
}

// ---------------------------------------------------------------------------
// Mux API

type MuxCreds = { id: string; secret: string };

async function mux<T>(
	creds: MuxCreds,
	method: string,
	path: string,
	body?: unknown,
): Promise<{ status: number; data: T | null; error: string }> {
	const res = await fetch(`https://api.mux.com${path}`, {
		method,
		headers: {
			authorization: `Basic ${btoa(`${creds.id}:${creds.secret}`)}`,
			...(body === undefined ? {} : { "content-type": "application/json" }),
		},
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const text = await res.text();
	let json: { data?: T; error?: { messages?: string[]; type?: string } } = {};
	try {
		json = text ? JSON.parse(text) : {};
	} catch {
		// Not JSON (a proxy's error page): the status says enough.
	}
	const error = res.ok ? "" : (json.error?.messages?.join("; ") ?? json.error?.type ?? `HTTP ${res.status}`);
	return { status: res.status, data: json.data ?? null, error };
}

// ---------------------------------------------------------------------------
// Names and config
// (the pure parts, names and settings, are in scripts/setup/config.ts)

function readRaw(path: string): Unstable_RawConfig {
	return experimental_readRawConfig({ config: path }).rawConfig;
}

function writeDeployConfig(config: Record<string, unknown>): void {
	const header = [
		MARKER,
		"// This deployment's own Worker settings, merged over wrangler.jsonc by",
		"// vite.config.ts at build time (docs/deploy.md). Re-run `pnpm run cloud:setup`",
		"// after pulling changes to wrangler.jsonc's bindings: it rewrites the keys",
		"// it manages (names, bindings, routes, origins) and keeps any others.",
		"// Git-ignored. Secrets don't go here.",
	].join("\n");
	writeFileSync(
		DEPLOY_CONFIG,
		`${header}\n${JSON.stringify({ $schema: "./node_modules/wrangler/config-schema.json", ...config }, null, "\t")}\n`,
	);
}

// ---------------------------------------------------------------------------
// Steps

async function preflight(flags: { account?: string }): Promise<{ subdomain: string }> {
	step("Preflight");
	if (!existsSync(WRANGLER)) fail("Wrangler isn't installed: run `pnpm install` first.");
	let whoami = await wrangler(["whoami", "--json"]);
	if (whoami.code !== 0) {
		if (!interactive)
			fail("Not logged in to Cloudflare: run `pnpm exec wrangler login` (or set CLOUDFLARE_API_TOKEN).");
		info("Not logged in to Cloudflare; opening `wrangler login`.");
		if ((await runLive(WRANGLER, ["login"], { stdin: "inherit" })) !== 0) fail("wrangler login failed.");
		whoami = await wrangler(["whoami", "--json"]);
		if (whoami.code !== 0) fail(`Still not logged in:\n${strip(whoami.stderr)}`);
	}
	const me = parseJsonOutput<{
		email?: string;
		authType?: string;
		accounts?: { id: string; name: string }[];
	}>(whoami.stdout);
	info(`Logged in${me.email ? ` as ${me.email}` : ""} (${me.authType ?? "unknown auth"}).`);
	const accounts = me.accounts ?? [];
	const wanted = flags.account ?? process.env.CLOUDFLARE_ACCOUNT_ID;
	if (wanted) {
		accountId = wanted;
	} else if (accounts.length === 1 && accounts[0]) {
		accountId = accounts[0].id;
	} else if (accounts.length > 1 && interactive) {
		accounts.forEach((a, i) => {
			info(`${i + 1}. ${a.name} (${a.id})`);
		});
		const picked = Number(await ask("Account number", "1"));
		accountId = accounts[picked - 1]?.id ?? fail("No such account.");
	} else {
		fail("Pick the Cloudflare account with --account <id> (or CLOUDFLARE_ACCOUNT_ID).");
	}
	childEnv.CLOUDFLARE_ACCOUNT_ID = accountId;
	const accountName = accounts.find((a) => a.id === accountId)?.name;
	info(`Account: ${accountName ? `${accountName} ` : ""}(${accountId})`);

	// Workers Paid: the subscriptions API needs billing access, which Wrangler's
	// login doesn't have, so this usually can't tell and only warns.
	const subs = await cf<unknown[]>("/subscriptions");
	if (subs.ok && Array.isArray(subs.result)) {
		if (/workers[ _-]?paid|workers[ _-]?standard|workers[ _-]?bundled/i.test(JSON.stringify(subs.result))) {
			info("Workers Paid: yes.");
		} else {
			warn("This account doesn't seem to have Workers Paid. Kinema needs it (containers, CPU limits):");
			warn("Workers & Pages -> Plans in the dashboard.");
		}
	} else {
		warn("Couldn't check for Workers Paid (no billing access). Kinema needs it: Workers & Pages -> Plans.");
	}

	const sub = await cf<{ subdomain?: string }>("/workers/subdomain");
	const subdomain = sub.result?.subdomain;
	if (!subdomain) {
		fail(
			"This account has no workers.dev subdomain yet. Open Workers & Pages in the dashboard once (it offers one), then re-run.",
		);
	}
	info(`workers.dev subdomain: ${subdomain}.workers.dev`);
	return { subdomain: subdomain ?? "" };
}

async function existingSecrets(name: string): Promise<Set<string>> {
	const result = await wrangler(["secret", "list", "--name", name, "--format", "json"]);
	if (result.code !== 0)
		fail(`Could not read existing secrets for ${name}. Check Wrangler permissions before retrying.`);
	return new Set(parseJsonOutput<{ name: string }[]>(result.stdout).map((s) => s.name));
}

async function ensureD1(name: string): Promise<string> {
	const find = async () =>
		(
			await cf<{ name: string; uuid: string }[]>(`/d1/database?name=${encodeURIComponent(name)}`)
		).result?.find((d) => d.name === name);
	const found = await find();
	if (found) {
		info(`D1 ${name}: exists (${found.uuid})`);
		return found.uuid;
	}
	await wranglerOrFail(["d1", "create", name], `Creating D1 ${name}`);
	const created = (await find()) ?? fail(`D1 ${name} was created but can't be found.`);
	info(`D1 ${name}: created (${created.uuid})`);
	return created.uuid;
}

async function ensureBucket(plan: Plan): Promise<void> {
	const { bucket } = plan;
	const found = await cf<unknown>(`/r2/buckets/${bucket}`);
	if (found.ok) info(`R2 bucket ${bucket}: exists`);
	else if (found.errors.some((e) => e.code === 10006)) {
		await wranglerOrFail(["r2", "bucket", "create", bucket], `Creating R2 bucket ${bucket}`);
		info(`R2 bucket ${bucket}: created`);
	} else fail(`Couldn't read R2 bucket ${bucket}: ${cfError(found)}`);

	// CORS: the web app's origins may PUT parts and read their ETag.
	type CorsRule = {
		allowed: { origins?: string[]; methods?: string[]; headers?: string[] };
		exposeHeaders?: string[];
		maxAgeSeconds?: number;
	};
	const cors = await cf<{ rules?: CorsRule[] }>(`/r2/buckets/${bucket}/cors`);
	const rules = cors.ok ? (cors.result?.rules ?? []) : [];
	const wanted = [plan.workersDevUrl, ...(plan.domain ? [`https://${plan.domain}`] : [])];
	const covers = (rule: CorsRule, origin: string) =>
		(rule.allowed.origins ?? []).some((o) => o === origin || o === "*") &&
		CORS_METHODS.every((m) => rule.allowed.methods?.includes(m));
	const missing = wanted.filter((origin) => !rules.some((rule) => covers(rule, origin)));
	if (missing.length === 0) {
		info(`R2 CORS: allows ${wanted.join(", ")}`);
	} else {
		const ours = rules.find((rule) => CORS_METHODS.every((m) => rule.allowed.methods?.includes(m)));
		if (ours) ours.allowed.origins = [...(ours.allowed.origins ?? []), ...missing];
		else
			rules.push({
				allowed: { origins: missing, methods: CORS_METHODS, headers: ["*"] },
				exposeHeaders: ["ETag"],
				maxAgeSeconds: 3600,
			});
		const file = join(scratchDir, "cors.json");
		writeFileSync(file, JSON.stringify({ rules }, null, 2));
		await wranglerOrFail(
			["r2", "bucket", "cors", "set", bucket, "--file", file, "--force"],
			"Setting R2 CORS",
		);
		info(`R2 CORS: added ${missing.join(", ")}`);
	}

	// Lifecycle: abort stale multipart uploads (R2's default rule) and move raw
	// footage to Infrequent Access after 30 days. Admins can change the
	// policy later in Kinema (it rewrites rules whose ids start with kinema-).
	type Rule = { id: string; abortMultipartUploadsTransition?: unknown };
	const lifecycle = await cf<{ rules?: Rule[] }>(`/r2/buckets/${bucket}/lifecycle`);
	if (!lifecycle.ok) fail(`Couldn't read the bucket's lifecycle rules: ${cfError(lifecycle)}`);
	const existing = lifecycle.result?.rules ?? [];
	if (!existing.some((r) => r.abortMultipartUploadsTransition)) {
		await wranglerOrFail(
			[
				"r2",
				"bucket",
				"lifecycle",
				"add",
				bucket,
				"kinema-abort-multipart",
				"--abort-multipart-days",
				String(ABORT_MULTIPART_DAYS),
				"--force",
			],
			"Adding the multipart-abort rule",
		);
		info(`R2 lifecycle: added abort incomplete multipart uploads after ${ABORT_MULTIPART_DAYS} days`);
	} else info("R2 lifecycle: incomplete multipart uploads are aborted (exists)");
	if (!existing.some((r) => r.id === RAW_IA_RULE)) {
		await wranglerOrFail(
			[
				"r2",
				"bucket",
				"lifecycle",
				"add",
				bucket,
				RAW_IA_RULE,
				"raw/",
				"--ia-transition-days",
				String(RAW_IA_DAYS),
				"--force",
			],
			"Adding the raw/ lifecycle rule",
		);
		info(`R2 lifecycle: added raw/ -> Infrequent Access after ${RAW_IA_DAYS} days`);
	} else info(`R2 lifecycle: ${RAW_IA_RULE} (exists)`);
}

async function ensureQueue(name: string): Promise<void> {
	const list = await cf<{ queue_name: string }[]>(`/queues?name=${encodeURIComponent(name)}`);
	if (!list.ok) fail(`Couldn't list queues: ${cfError(list)}`);
	if (list.result?.some((q) => q.queue_name === name)) {
		info(`Queue ${name}: exists`);
		return;
	}
	await wranglerOrFail(["queues", "create", name], `Creating queue ${name}`);
	info(`Queue ${name}: created`);
}

async function ensureIndex(name: string): Promise<void> {
	const found = await cf<{ config?: { dimensions?: number; metric?: string } }>(
		`/vectorize/v2/indexes/${name}`,
	);
	if (found.ok) {
		const { dimensions, metric } = found.result?.config ?? {};
		if (dimensions !== VECTOR_DIMENSIONS || metric !== VECTOR_METRIC) {
			fail(
				`Vectorize index ${name} exists with ${dimensions} dimensions and ${metric}; Kinema needs ${VECTOR_DIMENSIONS} and ${VECTOR_METRIC}. Pick another --name, or delete the index.`,
			);
		}
		info(`Vectorize ${name}: exists (${dimensions}, ${metric})`);
	} else if (found.errors.some((e) => e.code === 3000 || /not_found/.test(e.message))) {
		await wranglerOrFail(
			["vectorize", "create", name, "--dimensions", String(VECTOR_DIMENSIONS), "--metric", VECTOR_METRIC],
			`Creating Vectorize index ${name}`,
		);
		info(`Vectorize ${name}: created (${VECTOR_DIMENSIONS}, ${VECTOR_METRIC})`);
	} else fail(`Couldn't read Vectorize index ${name}: ${cfError(found)}`);

	const readIndexes = async () => {
		const meta = await cf<{ metadataIndexes: { propertyName: string; indexType: string }[] }>(
			`/vectorize/v2/indexes/${name}/metadata_index/list`,
		);
		if (!meta.ok || !meta.result?.metadataIndexes) {
			return fail(`Couldn't list ${name}'s metadata indexes: ${cfError(meta)}`);
		}
		return new Map(meta.result.metadataIndexes.map((m) => [m.propertyName, m.indexType.toLowerCase()]));
	};
	let have = await readIndexes();
	for (const property of VECTOR_METADATA_INDEXES) {
		if (!have.has(property)) {
			const result = await wrangler([
				"vectorize",
				"create-metadata-index",
				name,
				"--propertyName",
				property,
				"--type",
				"string",
			]);
			if (result.code === 0) continue;
			const error = strip(result.stderr || result.stdout);
			// Creation is asynchronous. A previous setup can have reserved the
			// name before the index appears in list-metadata-index.
			if (error.includes("[code: 40004]")) {
				for (const delay of [0, 1000, 3000, 5000, 10000]) {
					await new Promise((resolve) => setTimeout(resolve, delay));
					have = await readIndexes();
					if (have.has(property)) break;
				}
			}
			if (!have.has(property)) fail(`Indexing ${property} on ${name} failed:\n${error}`);
		}
		if (have.get(property) !== "string") {
			fail(`Vectorize ${name}: ${property} must be a string index. Found ${have.get(property)}.`);
		}
	}
	info(`Vectorize ${name}: metadata indexes ${VECTOR_METADATA_INDEXES.join(", ")}`);
}

/** A signed ListObjects on the bucket: catches wrong or wrongly scoped R2 credentials before anyone uploads. */
async function checkR2Credentials(
	id: string,
	secret: string,
	endpoint: string,
	bucket: string,
): Promise<void> {
	const aws = new AwsClient({ accessKeyId: id, secretAccessKey: secret, service: "s3", region: "auto" });
	const res = await aws.fetch(`${endpoint}/${bucket}?list-type=2&max-keys=1`);
	if (!res.ok) {
		fail(`R2 returned HTTP ${res.status}. Verify Object Read & Write on ${bucket}, then re-run setup.`);
	}
	info("R2 credentials: can read the bucket.");
}

function r2TokenInstructions(bucket: string): string {
	return [
		"R2 S3 credentials can't be created with Wrangler's login (creating API tokens needs a token",
		"with API Tokens permissions). Create them in the dashboard:",
		"  1. R2 Object Storage -> Overview -> Account Details -> API Tokens -> Manage.",
		"  2. Create Account API token.",
		"  3. Permissions: Object Read & Write.",
		`  4. Specify bucket(s): Apply to specific buckets only -> ${bucket}.`,
		"  5. Create Account API token, then copy the Access Key ID and the Secret Access Key",
		"     (the secret is shown once).",
	].join("\n");
}

type AuthConfig = { mode?: string; setupRequired?: boolean; setupTokenConfigured?: boolean };

/**
 * GET /auth/config until the Worker answers and, when setup just set
 * SETUP_TOKEN, until the version carrying it is live (secrets take a few
 * seconds to roll out). The last answer, or null if it never answered.
 */
async function smokeCheck(url: string, expectToken: boolean): Promise<AuthConfig | null> {
	let last: AuthConfig | null = null;
	for (let attempt = 0; attempt < 30; attempt++) {
		try {
			const res = await fetch(`${url}/auth/config`);
			if (res.ok) {
				last = (await res.json()) as AuthConfig;
				if (!expectToken || !last.setupRequired || last.setupTokenConfigured) return last;
			}
		} catch {
			// Not reachable yet.
		}
		await new Promise((r) => setTimeout(r, 3000));
	}
	return last;
}

// ---------------------------------------------------------------------------
// Main

function parseFlags() {
	return parseArgs({
		options: {
			name: { type: "string" },
			account: { type: "string" },
			domain: { type: "string" },
			qc: { type: "string" },
			"qc-image": { type: "string" },
			"team-name": { type: "string" },
			"team-slug": { type: "string" },
			"rotate-setup-token": { type: "boolean", default: false },
			"replace-secrets": { type: "boolean", default: false },
			force: { type: "boolean", default: false },
			yes: { type: "boolean", short: "y", default: false },
			help: { type: "boolean", short: "h", default: false },
		},
	}).values;
}

type Flags = ReturnType<typeof parseFlags>;

/** What setup will deploy, and the configs wrangler.deploy.jsonc is built from. */
type Deployment = {
	base: Unstable_RawConfig;
	existing: Unstable_RawConfig;
	plan: Plan;
	workerExists: boolean;
};

/** What to deploy: name, domain and quality checks, checked against this checkout and the account. */
async function chooseDeployment(flags: Flags, subdomain: string): Promise<Deployment> {
	step("Deployment");
	const base = readRaw(BASE_CONFIG);
	let existing: Unstable_RawConfig = {};
	let existingName: string | null = null;
	if (existsSync(DEPLOY_CONFIG)) {
		if (!readFileSync(DEPLOY_CONFIG, "utf8").startsWith(MARKER) && !flags.force) {
			fail(
				"wrangler.deploy.jsonc exists and wasn't written by setup. Move it aside (or pass --force to replace the keys setup manages).",
			);
		}
		existing = readRaw(DEPLOY_CONFIG);
		existingName = existing.name ?? BASE_NAME;
		if (existing.account_id && existing.account_id !== accountId && !flags.force) {
			fail(
				`wrangler.deploy.jsonc is for account ${existing.account_id}, not ${accountId}. Pass --force to switch.`,
			);
		}
	}
	const name = (flags.name ?? (await ask("Deployment name", existingName ?? BASE_NAME))).trim();
	if (!NAME_PATTERN.test(name)) fail(`"${name}": use 3 to 40 lowercase letters, digits and dashes.`);
	if (existingName && existingName !== name && !flags.force) {
		fail(
			`wrangler.deploy.jsonc is for "${existingName}", not "${name}". Pass --force to switch deployments.`,
		);
	}
	const service = await cf<unknown>(`/workers/services/${name}`);
	if (!service.ok && service.status !== 404) fail(`Could not check Worker ${name}: ${cfError(service)}`);
	const workerExists = service.ok;
	if (workerExists && existingName !== name && !flags.force) {
		const message = `A Worker named "${name}" already exists in this account and this checkout didn't set it up. Setup would update it and reuse its resources.`;
		if (!(await confirm(`${message} Continue?`))) fail(`${message} Pick another --name, or pass --force.`);
	}

	const firstRoute = existing.routes?.[0];
	const existingDomain = (typeof firstRoute === "string" ? firstRoute : firstRoute?.pattern) ?? "";
	const domain =
		(flags.domain ?? (await ask("Custom domain (empty: workers.dev only)", existingDomain)))
			.trim()
			.toLowerCase() || null;
	const existingContainers = existing.containers;
	const existingQc: QcMode =
		existingContainers === undefined
			? existing.name
				? "dockerfile"
				: "off"
			: existingContainers.length === 0
				? "off"
				: "image";
	const existingImage = existingContainers?.[0]?.image ?? null;
	let qcImage = flags["qc-image"] ?? (existingQc === "image" ? existingImage : null);
	let qc = (flags.qc ?? (flags["qc-image"] ? "image" : null)) as QcMode | null;
	if (!qc) {
		if (interactive) {
			info("Quality checks (QC) run ffmpeg in a Cloudflare Container, which needs an image:");
			info("  off        no QC for now (re-run setup to turn it on)");
			info("  image      a prebuilt qc-runner image (Docker Hub or registry.cloudflare.com)");
			info("  dockerfile build apps/qc-runner/Dockerfile here (needs Docker running)");
		}
		qc = (await ask("Quality checks", existingQc)) as QcMode;
	}
	if (!["off", "image", "dockerfile"].includes(qc))
		fail(`--qc must be off, image or dockerfile, not "${qc}".`);
	if (qc === "image") {
		qcImage = qcImage ?? ((await ask("qc-runner image reference")) || null);
		if (!qcImage) fail("--qc image needs --qc-image <registry/name:tag>.");
	}
	if (qc !== "dockerfile") {
		// Nothing below may touch Docker: Wrangler would only list local images, but don't let it try.
		childEnv.WRANGLER_DOCKER_BIN = join(scratchDir, "no-docker");
	}

	const names = resourceNames(base, name);
	const workersDevUrl = `https://${name}.${subdomain}.workers.dev`;
	const plan: Plan = {
		name,
		...names,
		workersDevUrl,
		domain,
		appOrigin: domain ? `https://${domain}` : workersDevUrl,
		qc,
		qcImage: qc === "image" ? qcImage : null,
		teamName: flags["team-name"] ?? null,
		teamSlug: flags["team-slug"] ?? null,
	};
	info(`Worker:     ${name}${workerExists ? " (exists)" : ""}`);
	info(`D1:         ${plan.databaseName}`);
	info(`R2 bucket:  ${plan.bucket}`);
	info(`Queues:     ${plan.queues.join(", ")}`);
	info(`Vectorize:  ${plan.indexes.join(", ")}`);
	info(`URL:        ${plan.appOrigin}${domain ? ` (and ${workersDevUrl})` : ""}`);
	info(`QC:         ${qc}${plan.qcImage ? ` (${plan.qcImage})` : ""}`);
	return { base, existing, plan, workerExists };
}

/** The Worker's secrets as gathered so far, and what's needed to finish them. */
type Credentials = {
	/** Secrets already on the Worker. */
	have: Set<string>;
	/** True when every one of `keys` is on the Worker and stays as it is. */
	keep: (...keys: SecretName[]) => boolean;
	/** What to set on the Worker. */
	secrets: Partial<Record<SecretName, string>>;
	muxCreds: MuxCreds | null;
	muxSystemWrite: boolean;
	r2Keep: boolean;
	r2Id: string;
	r2Secret: string;
	/** A new SETUP_TOKEN, to print at the end; null when the Worker keeps its own. */
	setupToken: string | null;
};

// Secrets already on the Worker are kept; values from the environment or
// prompts fill in what's missing (or replace them with --replace-secrets).
async function collectCredentials(flags: Flags, plan: Plan, workerExists: boolean): Promise<Credentials> {
	step("Credentials");
	const have = workerExists ? await existingSecrets(plan.name) : new Set<string>();
	const replace = flags["replace-secrets"] === true;
	const keep = (...keys: SecretName[]) => !replace && keys.every((k) => have.has(k));
	const secrets: Partial<Record<SecretName, string>> = {};
	const env = process.env;

	let muxCreds: MuxCreds | null = null;
	if (env.MUX_TOKEN_ID && env.MUX_TOKEN_SECRET) {
		muxCreds = { id: env.MUX_TOKEN_ID, secret: env.MUX_TOKEN_SECRET };
	} else if (!keep("MUX_TOKEN_ID", "MUX_TOKEN_SECRET")) {
		if (!interactive) fail("Mux credentials are required: set MUX_TOKEN_ID and MUX_TOKEN_SECRET.");
		info("Mux: Settings -> Access Tokens -> Generate new token, with Mux Video Read + Write");
		info("(and System Write, so setup can create the webhook and the signing key).");
		const id = await ask("Mux token id");
		const secret = id ? await askHidden("Mux token secret") : "";
		if (!id || !secret) fail("Mux credentials are required.");
		muxCreds = { id, secret };
	}
	let muxSystemWrite = false;
	if (muxCreds) {
		const who = await mux<{ permissions?: string[]; environment_name?: string }>(
			muxCreds,
			"GET",
			"/system/v1/whoami",
		);
		if (who.status === 401) fail("Mux rejected the token id and secret.");
		if (!who.data) fail(`Could not verify the Mux token: ${who.error || "missing token details"}`);
		const permissions = who.data?.permissions ?? [];
		muxSystemWrite = permissions.includes("system:write");
		if (!permissions.includes("video:write")) fail("The Mux token needs Mux Video Read + Write.");
		info(
			`Mux: token ok${who.data?.environment_name ? ` (environment ${who.data.environment_name})` : ""}${muxSystemWrite ? "" : "; no System Write, so the webhook and signing key are manual"}.`,
		);
	}
	if (keep("MUX_TOKEN_ID", "MUX_TOKEN_SECRET")) info("Mux token: already set on the Worker (kept).");
	else if (muxCreds) {
		secrets.MUX_TOKEN_ID = muxCreds.id;
		secrets.MUX_TOKEN_SECRET = muxCreds.secret;
	}

	// R2 S3 credentials: asked for after the bucket exists, so the token can be scoped to it.
	const r2Keep = keep("R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY");
	const r2Id = env.R2_ACCESS_KEY_ID ?? "";
	const r2Secret = env.R2_SECRET_ACCESS_KEY ?? "";
	if (!r2Keep && !(r2Id && r2Secret) && !interactive) {
		fail(
			`${r2TokenInstructions(plan.bucket)}\nThen set R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY and re-run.`,
		);
	}

	let setupToken: string | null = null;
	if (!have.has("SETUP_TOKEN") || flags["rotate-setup-token"]) {
		setupToken = randomBytes(32).toString("base64url");
		secrets.SETUP_TOKEN = setupToken;
	} else info("SETUP_TOKEN: already set on the Worker (kept).");
	return { have, keep, secrets, muxCreds, muxSystemWrite, r2Keep, r2Id, r2Secret, setupToken };
}

/** D1, the bucket, the queues and the Vectorize indexes. Returns the D1 database id. */
async function createResources(plan: Plan): Promise<string> {
	step("Cloudflare resources");
	const databaseId = await ensureD1(plan.databaseName);
	await ensureBucket(plan);
	for (const queue of plan.queues) await ensureQueue(queue);
	for (const index of plan.indexes) await ensureIndex(index);
	return databaseId;
}

async function setR2Credentials(plan: Plan, credentials: Credentials): Promise<void> {
	const { keep, secrets, r2Keep } = credentials;
	let { r2Id, r2Secret } = credentials;
	step("R2 credentials");
	const r2Endpoint = `https://${accountId}.r2.cloudflarestorage.com`;
	if (r2Keep) {
		info("Already set on the Worker (kept).");
	} else {
		if (!(r2Id && r2Secret)) {
			out(r2TokenInstructions(plan.bucket).replace(/^/gm, "    "));
			r2Id = await ask("R2 Access Key ID");
			r2Secret = r2Id ? await askHidden("R2 Secret Access Key") : "";
			if (!r2Id || !r2Secret) fail("R2 credentials are required.");
		}
		secrets.R2_ACCESS_KEY_ID = r2Id;
		secrets.R2_SECRET_ACCESS_KEY = r2Secret;
		await checkR2Credentials(r2Id, r2Secret, r2Endpoint, plan.bucket);
	}
	if (!keep("R2_ENDPOINT")) secrets.R2_ENDPOINT = r2Endpoint;
	if (!keep("R2_BUCKET_NAME")) secrets.R2_BUCKET_NAME = plan.bucket;
}

function writeConfig({ base, existing, plan }: Deployment, databaseId: string): void {
	step("wrangler.deploy.jsonc");
	writeDeployConfig(deployConfig(base, existing, plan, databaseId, accountId));
	info(`Wrote ${DEPLOY_CONFIG}`);
}

/** Mux: the signing key and the webhook. Returns what's left to do by hand. */
async function setUpMux(plan: Plan, credentials: Credentials): Promise<string[]> {
	const { name, workersDevUrl } = plan;
	const { have, keep, secrets, muxCreds, muxSystemWrite } = credentials;
	const env = process.env;
	step("Mux");
	const manual: string[] = [];
	if (env.MUX_SIGNING_KEY && env.MUX_PRIVATE_KEY && !keep("MUX_SIGNING_KEY", "MUX_PRIVATE_KEY")) {
		secrets.MUX_SIGNING_KEY = env.MUX_SIGNING_KEY;
		secrets.MUX_PRIVATE_KEY = env.MUX_PRIVATE_KEY;
		info("Signing key: from MUX_SIGNING_KEY / MUX_PRIVATE_KEY.");
	} else if (keep("MUX_SIGNING_KEY", "MUX_PRIVATE_KEY")) {
		info("Signing key: already set on the Worker (kept).");
	} else if (muxCreds && muxSystemWrite) {
		const key = await mux<{ id: string; private_key?: string }>(muxCreds, "POST", "/system/v1/signing-keys");
		if (!key.data?.private_key) fail(`Creating a Mux signing key failed: ${key.error}`);
		secrets.MUX_SIGNING_KEY = key.data?.id;
		secrets.MUX_PRIVATE_KEY = key.data?.private_key;
		info(`Signing key: created ${key.data?.id}.`);
	} else {
		info("Signing key: Mux -> Settings -> Signing Keys -> Generate new key (Video).");
		const id = await ask("Mux signing key id");
		const privateKey = id ? await askHidden("Its base64 private key") : "";
		if (id && privateKey) {
			secrets.MUX_SIGNING_KEY = id;
			secrets.MUX_PRIVATE_KEY = privateKey;
		} else {
			manual.push(
				`Mux signing key: create one (Settings -> Signing Keys), then set MUX_SIGNING_KEY and MUX_PRIVATE_KEY and re-run setup. Playback fails until then.`,
			);
		}
	}

	const webhookUrl = `${workersDevUrl}/webhooks/mux`;
	if (muxCreds && muxSystemWrite) {
		const hooks: { id: string; address: string }[] = [];
		for (let page = 1; ; page++) {
			const list = await mux<{ id: string; address: string }[]>(
				muxCreds,
				"GET",
				`/system/v1/webhooks?limit=100&page=${page}`,
			);
			if (!list.data) fail(`Listing Mux webhooks failed: ${list.error}`);
			hooks.push(...(list.data ?? []));
			if ((list.data ?? []).length < 100) break;
		}
		const hook = hooks.find((h) => h.address === webhookUrl);
		if (hook && have.has("MUX_WEBHOOK_SECRET")) {
			info(`Webhook: ${webhookUrl} exists (${hook.id}).`);
		} else {
			// The signing secret is only returned on create; without it stored, start over.
			if (hook) {
				await mux(muxCreds, "DELETE", `/system/v1/webhooks/${hook.id}`);
				info(`Webhook: replaced ${hook.id}, whose signing secret wasn't stored.`);
			}
			const created = await mux<{ id: string; signing_secret?: string }>(
				muxCreds,
				"POST",
				"/system/v1/webhooks",
				{
					address: webhookUrl,
				},
			);
			if (!created.data?.signing_secret) fail(`Creating the Mux webhook failed: ${created.error}`);
			secrets.MUX_WEBHOOK_SECRET = created.data?.signing_secret;
			info(`Webhook: created ${created.data?.id} -> ${webhookUrl}.`);
		}
	} else if (!have.has("MUX_WEBHOOK_SECRET")) {
		info(`Webhook: Mux -> Settings -> Webhooks -> Create new webhook, URL ${webhookUrl}.`);
		const secret = await askHidden("Its signing secret (empty: later)");
		if (secret) secrets.MUX_WEBHOOK_SECRET = secret;
		else
			manual.push(
				`Mux webhook: create one at ${webhookUrl} (Settings -> Webhooks), then: pnpm exec wrangler secret put MUX_WEBHOOK_SECRET --name ${name}`,
			);
	} else {
		info(
			"Webhook: secret already set on the Worker (kept; set MUX_TOKEN_ID/MUX_TOKEN_SECRET to re-check it).",
		);
	}
	return manual;
}

async function migrateBuildDeploy(): Promise<void> {
	step("Database migrations");
	if ((await runLive("pnpm", ["run", "cloud:db:migrate:remote"], { cwd: ROOT })) !== 0)
		fail("pnpm cloud:db:migrate:remote failed.");
	step("Build");
	if ((await runLive("pnpm", ["run", "cloud:build"], { cwd: ROOT })) !== 0) fail("pnpm cloud:build failed.");
	step("Deploy");
	if ((await runLive(WRANGLER, ["deploy"], { cwd: ROOT })) !== 0) fail("wrangler deploy failed.");
}

async function setSecrets(name: string, { have, secrets }: Credentials): Promise<void> {
	step("Secrets");
	const toSet = Object.entries(secrets).filter((entry): entry is [string, string] => !!entry[1]);
	if (toSet.length) {
		const result = await wrangler(
			["secret", "bulk", "--name", name],
			JSON.stringify(Object.fromEntries(toSet)),
		);
		if (result.code !== 0) fail(`wrangler secret bulk failed:\n${strip(result.stderr || result.stdout)}`);
		info(`Set ${toSet.map(([k]) => k).join(", ")}.`);
	}
	const kept = SECRETS.filter((s) => !secrets[s] && have.has(s));
	if (kept.length) info(`Kept ${kept.join(", ")}.`);
	const unset = SECRETS.filter((s) => !secrets[s] && !have.has(s));
	if (unset.length) warn(`Not set: ${unset.join(", ")}.`);
}

async function checkWorker({ workersDevUrl }: Plan, { secrets }: Credentials): Promise<AuthConfig | null> {
	step("Check");
	const config = await smokeCheck(workersDevUrl, secrets.SETUP_TOKEN !== undefined);
	if (!config) warn(`${workersDevUrl}/auth/config didn't answer yet; try it in a minute.`);
	else info(`${workersDevUrl}/auth/config: ${JSON.stringify(config)}`);
	return config;
}

function printSummary(
	plan: Plan,
	setupToken: string | null,
	config: AuthConfig | null,
	manual: readonly string[],
): void {
	const { domain, qc } = plan;
	step("Done");
	if (config?.setupRequired)
		info(`Open ${plan.appOrigin}/setup and claim this instance (the first account is admin).`);
	else info(`Open ${plan.appOrigin}`);
	if (setupToken) {
		info(`Setup token (shown once; it works once): ${setupToken}`);
	} else if (config?.setupRequired) {
		info(
			"Setup token: the one printed when SETUP_TOKEN was first set (re-run with --rotate-setup-token for a new one).",
		);
	}
	if (!domain) {
		info("Custom domain: re-run with --domain kinema.example.com (a hostname on a zone in this account);");
		info("it adds the route, points APP_ORIGIN/API_ORIGIN at it and allows it in the bucket's CORS rule.");
	}
	if (qc === "off") {
		info("Uploads skip quality checks. To enable them, re-run pnpm run cloud:setup with");
		info("--qc image --qc-image <ref> (a prebuilt qc-runner image) or --qc dockerfile (needs Docker).");
	}
	for (const line of manual) warn(line);
}

async function main(): Promise<void> {
	const flags = parseFlags();
	if (flags.help) {
		out(HELP);
		return;
	}
	interactive = !flags.yes && process.stdin.isTTY === true;
	out("Kinema self-host setup");

	const { subdomain } = await preflight({ account: flags.account });
	const deployment = await chooseDeployment(flags, subdomain);
	const { plan } = deployment;
	const credentials = await collectCredentials(flags, plan, deployment.workerExists);
	const databaseId = await createResources(plan);
	await setR2Credentials(plan, credentials);
	writeConfig(deployment, databaseId);
	const manual = await setUpMux(plan, credentials);
	await migrateBuildDeploy();
	await setSecrets(plan.name, credentials);
	const config = await checkWorker(plan, credentials);
	printSummary(plan, credentials.setupToken, config, manual);
}

await main()
	.catch((error: unknown) => {
		process.stdout.write(
			`\nSetup stopped: ${error instanceof SetupError ? error.message : error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
		);
		process.exitCode = 1;
	})
	.finally(() => {
		rmSync(scratchDir, { recursive: true, force: true });
		process.stdin.pause();
	});
