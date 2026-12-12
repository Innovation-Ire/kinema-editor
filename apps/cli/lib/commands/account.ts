// Sign-in and automation: login, logout, whoami, keys, webhooks, events, api,
// batch, mcp-config.

import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { type ApiKey, batchBody, EVENT_TYPES, type KinemaEvent, type WhoAmIResponse } from "#shared/api.ts";
import {
	ApiError,
	AuthError,
	accessLogin,
	bearerAuth,
	DEFAULT_SERVER,
	isLocalServer,
	KinemaApi,
	normalizeServer,
	serverAuthMode,
} from "../api.ts";
import { buildCreateKeyBody, buildCreateWebhookBody, int, list, str } from "../bodies.ts";
import type { Ctx } from "../context.ts";
import { isApiKey, keyServerFor, readKey } from "../credentials.ts";
import { describeError, UsageError } from "../errors.ts";
import { emitJson, formatTable, out, warn } from "../format.ts";
import { tailEvents } from "../sse.ts";
import { loadConfig, saveConfig } from "../state.ts";
import { versionInfo } from "../version.ts";

const day = (ms: number | null) => (ms === null ? "never" : new Date(ms).toISOString().slice(0, 10));

// ---------------------------------------------------------------------------
// login / logout / whoami

export async function login(ctx: Ctx): Promise<void> {
	if (ctx.values.key === true) return loginWithKey(ctx);
	// Cloudflare Access: unchanged from before API keys.
	const named = str(ctx.values, "server") ?? process.env.KINEMA_SERVER ?? loadConfig().server;
	if (!named && versionInfo().runtime === "binary") {
		throw new UsageError(
			"pass --key to store an API key, or --server <url> to sign in with Cloudflare Access",
			"login",
		);
	}
	const server = normalizeServer(named ?? DEFAULT_SERVER);
	// A server with its own sign-in has no Access to sign in with: keys only.
	if ((await serverAuthMode(server)) === "builtin") throw AuthError.builtinNeedsKey(server);
	saveConfig({ ...loadConfig(), server });
	out(`server: ${server} (saved to ~/.kinema/config.json)`);
	if (!isLocalServer(server)) await accessLogin(server);
	const { user, team } = await (await ctx.apiFor(server)).whoami();
	ctx.result({ server, via: "access", user, team }, () =>
		out(`signed in as ${user.email} (${user.role}) in ${team.name}`),
	);
}

async function loginWithKey(ctx: Ctx): Promise<void> {
	const config = loadConfig();
	const server = keyServerFor(str(ctx.values, "server"), config);
	const key = await readKey();
	if (!isApiKey(key)) {
		throw new UsageError(
			"that is not a Kinema API key (knm_…); pipe it in or paste it at the prompt",
			"login",
		);
	}
	// Check it before storing it, so a typo is caught now rather than on the next command.
	const api = new KinemaApi(server, bearerAuth(key));
	const who = await api.whoami();
	const user = who.user;
	await ctx.store.set(server, key);
	saveConfig({ ...loadConfig(), apiServer: server });
	if (process.env.KINEMA_API_KEY)
		warn("KINEMA_API_KEY is set in this shell and takes precedence over the stored key");
	ctx.result({ server, store: ctx.store.kind, user, team: who.team, key: who.key }, () => {
		const name = who.key ? `key "${who.key.name}" (${who.key.id})` : "the key";
		out(
			`stored ${name} for ${server} in the ${ctx.store.kind === "keychain" ? "macOS Keychain" : "credentials file"}`,
		);
		out(`signed in as ${user.email} (${user.role})`);
	});
}

export async function logout(ctx: Ctx): Promise<void> {
	const config = loadConfig();
	const server = keyServerFor(str(ctx.values, "server"), config);
	const removed = await ctx.store.delete(server);
	if (config.apiServer === server) {
		const { apiServer: _, ...rest } = config;
		saveConfig(rest);
	}
	if (process.env.KINEMA_API_KEY)
		warn("KINEMA_API_KEY is still set in this shell; unset it to stop using that key");
	ctx.result({ server, removed }, () =>
		out(removed ? `removed the stored key for ${server}` : `no stored key for ${server}`),
	);
}

function constraintsText(c: WhoAmIResponse["constraints"]): string[] {
	if (!c) return [];
	const lines = [
		c.folderIds ? `folders ${c.folderIds.join(", ")} (and below)` : "",
		c.videoKinds ? `video kinds ${c.videoKinds.join(", ")}` : "",
		c.allowedIps ? `from ${c.allowedIps.join(", ")}` : "",
		`${c.rateLimitPerMinute ?? 300} requests a minute`,
	];
	return lines.filter(Boolean);
}

export async function whoami(ctx: Ctx): Promise<void> {
	const creds = await ctx.credentials();
	const res = await (await ctx.api()).whoami();
	const data = { ...res, server: creds.server, keySource: creds.keySource };
	ctx.result(data, () => {
		out(`user     ${res.user.name} <${res.user.email}> (${res.user.role})`);
		out(`team     ${res.team.name} (${res.team.slug}, ${res.team.id})`);
		out(`server   ${creds.server}`);
		const via =
			res.via === "api_key"
				? `API key from ${creds.keySource}`
				: res.via === "session"
					? "Kinema sign-in"
					: "Cloudflare Access";
		out(`via      ${via}`);
		if (res.key) {
			out(`key      ${res.key.name} (${res.key.id}, ${res.key.hint}), expires ${day(res.key.expiresAt)}`);
		}
		out(`scopes   ${res.effectiveScopes.join(", ") || "none"}`);
		const limits = constraintsText(res.constraints);
		if (limits.length > 0) out(`limits   ${limits.join("; ")}`);
	});
}

// ---------------------------------------------------------------------------
// keys

function keyRows(keys: ApiKey[]): string[] {
	return formatTable(
		keys.map((k) => [
			k.id,
			k.name,
			k.hint,
			k.revokedAt ? "revoked" : `expires ${day(k.expiresAt)}`,
			`used ${k.lastUsedAt ? day(k.lastUsedAt) : "never"}`,
			k.scopes.join(","),
		]),
	);
}

function printSecret(key: ApiKey, secret: string): void {
	out(`key ${key.name} (${key.id}); the secret is shown only now:`);
	process.stdout.write(`${secret}\n`);
	out(`store it with: printf %s '<secret>' | kinema login --key   (or set KINEMA_API_KEY)`);
}

export async function keys(ctx: Ctx, args: string[]): Promise<void> {
	const [sub, id, ...extra] = args;
	const needId = (what: string) => {
		if (!id || extra.length > 0) throw new UsageError(`usage: kinema keys ${what} <keyId>`, "keys");
		return id;
	};
	const api = await ctx.api();
	switch (sub) {
		case "list": {
			const res = await ctx.paged("keys", (page) => api.listKeys(page));
			return ctx.result(res, () => {
				if (res.data.length === 0) out("no API keys");
				for (const line of keyRows(res.data)) out(line);
			});
		}
		case "create": {
			if (id) throw new UsageError(`unexpected argument ${id}; the name goes in --name`, "keys");
			const res = await api.createKey(buildCreateKeyBody(ctx.values));
			return ctx.result(res, () => printSecret(res.key, res.secret));
		}
		case "rotate": {
			const keyId = needId("rotate");
			// Rotating revokes the old key: if it is the one this CLI uses, keep the
			// store in step. Secrets don't carry the key id, so ask before rotating.
			const creds = await ctx.credentials();
			const usingIt = !!creds.key && (await api.whoami()).key?.id === keyId;
			const res = await api.rotateKey(keyId);
			let updated = false;
			if ((creds.keySource === "keychain" || creds.keySource === "file") && usingIt) {
				await ctx.store.set(creds.server, res.secret);
				updated = true;
			}
			return ctx.result({ ...res, storedKeyUpdated: updated }, () => {
				printSecret(res.key, res.secret);
				if (updated) out("this was the stored key; the stored copy now holds the new secret");
				else if (creds.keySource === "env" && usingIt) {
					warn("this was KINEMA_API_KEY; update the variable to the new secret");
				}
			});
		}
		case "revoke": {
			const keyId = needId("revoke");
			const res = await api.revokeKey(keyId);
			return ctx.result(res, () => out(`revoked ${res.key.name} (${keyId})`));
		}
		default:
			throw new UsageError("usage: kinema keys list|create|rotate|revoke", "keys");
	}
}

// ---------------------------------------------------------------------------
// webhooks

export async function webhooks(ctx: Ctx, args: string[]): Promise<void> {
	const [sub, id, ...extra] = args;
	const needId = (what: string) => {
		if (!id || extra.length > 0)
			throw new UsageError(`usage: kinema webhooks ${what} <webhookId>`, "webhooks");
		return id;
	};
	const api = await ctx.api();
	switch (sub) {
		case "list": {
			const res = await ctx.paged("webhooks", (page) => api.listWebhooks(page));
			return ctx.result(res, () => {
				if (res.data.length === 0) out("no webhooks");
				const rows = res.data.map((w) => [
					w.id,
					w.enabled ? "enabled" : `disabled${w.disabledReason ? ` (${w.disabledReason})` : ""}`,
					w.eventTypes?.join(",") ?? "all events",
					w.lastDeliveryStatus === null ? "" : `last ${w.lastDeliveryStatus}`,
					w.url,
				]);
				for (const line of formatTable(rows)) out(line);
			});
		}
		case "create": {
			if (id) throw new UsageError(`unexpected argument ${id}; the URL goes in --url`, "webhooks");
			const res = await api.createWebhook(buildCreateWebhookBody(ctx.values));
			return ctx.result(res, () => {
				out(`webhook ${res.webhook.id} -> ${res.webhook.url}`);
				out("signing secret (shown only now; verify the Kinema-Signature header with it):");
				process.stdout.write(`${res.secret}\n`);
			});
		}
		case "delete": {
			const webhookId = needId("delete");
			const res = await api.deleteWebhook(webhookId);
			return ctx.result(res, () => out(`deleted ${webhookId} (${res.webhook.url})`));
		}
		case "test": {
			const webhookId = needId("test");
			const res = await api.testWebhook(webhookId);
			return ctx.result(res, () => {
				const d = res.delivery;
				out(
					`sent a test event to ${webhookId}: ${d.status === null ? `failed (${d.error ?? "network error"})` : `HTTP ${d.status}`}`,
				);
			});
		}
		default:
			throw new UsageError("usage: kinema webhooks list|create|delete|test", "webhooks");
	}
}

// ---------------------------------------------------------------------------
// events

function eventLine(e: KinemaEvent): string {
	const refs = [
		e.videoId ? `video=${e.videoId}` : "",
		e.commentId ? `comment=${e.commentId}` : "",
		e.folderId ? `folder=${e.folderId}` : "",
		e.actor ? `by ${e.actor.user.name}${e.actor.keyId ? ` (key ${e.actor.keyId})` : ""}` : "",
	].filter(Boolean);
	return `#${e.id}  ${new Date(e.createdAt).toISOString()}  ${e.type}  ${refs.join("  ")}`;
}

export async function events(ctx: Ctx, args: string[]): Promise<void> {
	const [sub, ...extra] = args;
	if (sub !== "tail" || extra.length > 0)
		throw new UsageError(
			"usage: kinema events tail [--types a,b] [--after id] [--video id] [--folder id]",
			"events",
		);
	const types = list(ctx.values, "types");
	const bad = types?.filter((t) => !(EVENT_TYPES as readonly string[]).includes(t)) ?? [];
	if (bad.length > 0)
		throw new UsageError(
			`unknown event types ${bad.join(", ")}; expected ${EVENT_TYPES.join(", ")}`,
			"events",
		);
	const after = str(ctx.values, "after") ?? str(ctx.values, "cursor");
	if (after !== undefined && !/^\d+$/.test(after))
		throw new UsageError("--after must be an event id (a number) or a nextCursor", "events");
	const videoId = str(ctx.values, "video");
	const folderId = str(ctx.values, "folder");
	const count = int(ctx.values, "count", "events");
	const api = await ctx.api();
	let seen = 0;
	const stop = new AbortController();
	process.once("SIGINT", () => stop.abort());
	process.once("SIGTERM", () => stop.abort());
	await tailEvents({
		lastEventId: after ?? null,
		signal: stop.signal,
		open: (lastEventId, signal) =>
			api.send("GET", "/api/events/stream", {
				// The server filters by type, video and folder (that folder and below).
				query: { types: types?.join(","), video: videoId, folder: folderId, cursor: lastEventId },
				headers: { accept: "text/event-stream", ...(lastEventId ? { "last-event-id": lastEventId } : {}) },
				retry: false,
				timeoutMs: null,
				signal,
			}),
		onEvent: (event) => {
			if (types && !types.includes(event.type)) return true;
			if (videoId && event.videoId !== videoId) return true;
			if (ctx.json) emitJson(event, { ndjson: true });
			else out(eventLine(event));
			seen++;
			return count === undefined || seen < count;
		},
	});
}

// ---------------------------------------------------------------------------
// api: the raw escape hatch

const METHODS = ["GET", "POST", "PATCH", "PUT", "DELETE"];

export function apiPath(path: string): string {
	const withSlash = path.startsWith("/") ? path : `/${path}`;
	if (/^\/(api|mcp)(\/|$|\?)/.test(withSlash) || withSlash.startsWith("/openapi.json")) return withSlash;
	return `/api${withSlash}`;
}

async function readData(data: string | undefined, command = "api"): Promise<unknown> {
	if (data === undefined) return undefined;
	let text = data;
	if (data === "@-") text = await Bun.stdin.text();
	else if (data.startsWith("@")) {
		const file = data.slice(1);
		if (!existsSync(file)) throw new UsageError(`file not found: ${file}`, command);
		text = readFileSync(file, "utf8");
	}
	try {
		return JSON.parse(text);
	} catch {
		throw new UsageError(
			command === "api" ? "--data must be JSON (or @file / @- holding JSON)" : `${data} must hold JSON`,
			command,
		);
	}
}

export async function apiCommand(ctx: Ctx, args: string[]): Promise<void> {
	const [method, path, ...extra] = args;
	const upper = method?.toUpperCase();
	if (!upper || !path || extra.length > 0 || !METHODS.includes(upper)) {
		throw new UsageError(`usage: kinema api <${METHODS.join("|")}> <path> [--data json|@file]`, "api");
	}
	const body = await readData(str(ctx.values, "data"));
	const res = await (await ctx.api()).raw(upper, apiPath(path), body);
	if (typeof res.body === "string") {
		if (ctx.json) emitJson({ status: res.status, contentType: res.contentType, body: res.body });
		else process.stdout.write(res.body.endsWith("\n") || !res.body ? res.body : `${res.body}\n`);
		return;
	}
	emitJson(res.body ?? null);
}

// ---------------------------------------------------------------------------
// batch: up to 50 API requests in one round trip

export async function batch(ctx: Ctx, args: string[]): Promise<void> {
	const [file, ...extra] = args;
	if (!file || extra.length > 0) throw new UsageError("usage: kinema batch <file.json|->", "batch");
	const input = await readData(file === "-" ? "@-" : `@${file}`, "batch");
	// A bare array is the requests; an object may also say stopOnError.
	const body = Array.isArray(input) ? { requests: input } : (input as Record<string, unknown>);
	const parsed = batchBody.safeParse({
		...body,
		...(ctx.values["stop-on-error"] === true ? { stopOnError: true } : {}),
	});
	if (!parsed.success) {
		throw new UsageError(`not a valid batch: ${z.prettifyError(parsed.error).replace(/\n/g, "; ")}`, "batch");
	}
	const res = await (await ctx.api()).batch(parsed.data);
	ctx.result(res, () => {
		for (const [i, r] of res.results.entries()) {
			const req = parsed.data.requests[i];
			const error = (r.body as { error?: { code: string; message: string } } | null)?.error;
			const outcome = r.skipped ? "skipped" : String(r.status);
			out(
				`${i + 1}\t${outcome}\t${req?.method} ${req?.path}${error ? `\t${error.code}: ${error.message}` : ""}`,
			);
		}
	});
	// The results are printed either way; the exit code says whether all of them worked.
	const failed = res.results.findIndex((r) => !r.skipped && r.status >= 400);
	const failure = res.results[failed];
	if (failure) {
		const error = (failure.body as { error?: { code: string; message: string; hint?: string } } | null)
			?.error;
		const described = describeError(
			new ApiError(failure.status, error?.code ?? "http_error", error?.message ?? `HTTP ${failure.status}`, {
				hint: error?.hint ?? null,
			}),
		);
		warn(`request ${failed + 1} failed: ${described.message}${described.hint ? ` (${described.hint})` : ""}`);
		process.exitCode = described.exitCode;
	}
}

// ---------------------------------------------------------------------------
// mcp-config

export async function mcpConfig(ctx: Ctx): Promise<void> {
	const server = keyServerFor(str(ctx.values, "server"), loadConfig());
	const url = `${server}/mcp`;
	let secret = "$KINEMA_API_KEY";
	// biome-ignore lint/suspicious/noTemplateCurlyInString: a literal ${VAR}, which Claude Code expands in .mcp.json
	let jsonSecret = "${KINEMA_API_KEY}";
	if (ctx.values["include-secret"] === true) {
		const creds = await ctx.credentials();
		if (!creds.key)
			throw new UsageError(
				"no API key to include; set KINEMA_API_KEY or run kinema login --key",
				"mcp-config",
			);
		secret = creds.key;
		jsonSecret = creds.key;
	}
	const command = `claude mcp add --transport http kinema ${url} --header "Authorization: Bearer ${secret}"`;
	const config = {
		mcpServers: { kinema: { type: "http", url, headers: { Authorization: `Bearer ${jsonSecret}` } } },
	};
	ctx.result({ command, config, url, includesSecret: secret !== "$KINEMA_API_KEY" }, () => {
		process.stdout.write(`${command}\n\n${JSON.stringify(config, null, 2)}\n`);
		if (secret === "$KINEMA_API_KEY") {
			warn("the key is read from $KINEMA_API_KEY when Claude starts; --include-secret embeds it instead");
		} else {
			warn("this output contains the secret; don't commit or paste it anywhere shared");
		}
	});
}
