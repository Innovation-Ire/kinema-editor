// Kinema API v2 client for the CLI, typed against shared/contract.ts and
// shared/api.ts (the registry in shared/operations*.ts is the source of truth).
//
// Auth, one of:
// - An API key (`Authorization: Bearer knm_…`) against the public
//   API host, API_SERVER, which is not behind Cloudflare Access. See
//   apps/cli/lib/credentials.ts for where the key comes from.
// - Cloudflare Access: the CLI gets the user's Access JWT from
//   `cloudflared access token -app=<server>` (after a one-time
//   `cloudflared access login <server>`) and sends it in the
//   `cf-access-token` header, which Access accepts from command-line clients;
//   Access then hands the Worker the validated identity in
//   `Cf-Access-Jwt-Assertion`.
// - Nothing, for a localhost server: the Worker uses its dev identity there.
// A server in built-in sign-in mode (GET /auth/config says "builtin") takes
// API keys only: people create one in the web app and store it with
// `kinema login --key`.
//
// v2 conventions handled here: every list is `{ data, nextCursor }`
// (`listAll` follows cursors); writes carry an Idempotency-Key, so they are
// retried safely; PATCHes take If-Match; errors carry `hint` and `requestId`.

import type { z } from "zod";
import type {
	ApiKey,
	ApiKeySecretResponse,
	BatchResponse,
	batchBody,
	createApiKeyBody,
	createWebhookBody,
	EventListResponse,
	Webhook,
	WebhookDelivery,
	WebhookSecretResponse,
	WhoAmIResponse,
} from "#shared/api.ts";
import {
	type ApiError as ApiErrorBody,
	type Comment,
	type CommentExpanded,
	completeUploadBody,
	createCommentBody,
	createFolderBody,
	createVariantBody,
	createVersionBody,
	createVideoBody,
	type DeleteResult,
	type DownloadResponse,
	type FileRole,
	type Folder,
	type FolderExpanded,
	type FramesResponse,
	importFileBody,
	type ListResponse,
	type SearchHit,
	setLinksBody,
	signPartsBody,
	startUploadBody,
	type TranscriptResponse,
	type Upload,
	updateCommentBody,
	updateFolderBody,
	updateVideoBody,
	type uploadPartSchema,
	type VersionGroup,
	type Video,
	type VideoExpanded,
	type VideoFile,
} from "#shared/contract.ts";
import type { QcReport, QcRun, qcProfileResponseSchema, runQcBody } from "#shared/operations/qc.ts";
import { updateFileBody } from "#shared/schemas/storage.ts";
import { warn } from "./format.ts";

export const DEFAULT_SERVER = "http://localhost:5296";
declare const KINEMA_API_SERVER: string | undefined;
/**
 * The public API host (no Cloudflare Access, API keys only) used when neither
 * --server nor KINEMA_SERVER names one. Set when building the binary
 * (apps/cli/build.ts: KINEMA_API_SERVER, else the deployment's API_ORIGIN in
 * wrangler.deploy.jsonc); otherwise a local `pnpm dev` server.
 */
export const API_SERVER =
	typeof KINEMA_API_SERVER === "string" && KINEMA_API_SERVER ? KINEMA_API_SERVER : DEFAULT_SERVER;

export function normalizeServer(url: string): string {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new Error(`server must be an http(s) URL: ${url}`);
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error(`server must be an http(s) URL: ${url}`);
	}
	return parsed.origin;
}

export function isLocalServer(server: string): boolean {
	const host = new URL(server).hostname;
	return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

export class ApiError extends Error {
	/** For 429 rate_limited: the server's Retry-After, in seconds. */
	retryAfterSeconds?: number;
	/** The server's next step for this error (v2 errors carry one). */
	readonly hint: string | null;
	/** Structured extras: missingScopes, the current etag on 412, the failing field. */
	readonly details: Record<string, unknown> | null;
	/** Kinema-Request-Id, to quote when reporting a problem. */
	readonly requestId: string | null;

	constructor(
		readonly status: number,
		readonly code: string,
		message: string,
		extra: {
			hint?: string | null;
			details?: Record<string, unknown> | null;
			requestId?: string | null;
		} = {},
	) {
		super(message);
		this.name = "ApiError";
		this.hint = extra.hint ?? null;
		this.details = extra.details ?? null;
		this.requestId = extra.requestId ?? null;
	}
}

/** No usable credentials, or the request never reached the API (Cloudflare Access stopped it). */
export class AuthError extends Error {
	constructor(
		message: string,
		readonly code: string,
		readonly hint: string | null,
	) {
		super(message);
		this.name = "AuthError";
	}

	/** The server signs people in itself (AUTH_MODE=builtin): the CLI uses an API key made in the web app. */
	static builtinNeedsKey(server: string): AuthError {
		return new AuthError(
			`${server} uses Kinema's own sign-in; the CLI signs in with an API key from it`,
			"api_key_required",
			`create a key in the web app (Settings → API keys) on ${server}, then store it with: kinema login --key --server ${server}`,
		);
	}

	static notSignedIn(server: string, detail: string): AuthError {
		return new AuthError(
			`not signed in to ${server} (${detail})`,
			"not_signed_in",
			`set KINEMA_API_KEY or run kinema login --key; or sign in with Cloudflare Access: kinema login --server ${server}`,
		);
	}
}

// ---------------------------------------------------------------------------
// How the server signs people in

/**
 * The server's sign-in mode from its unauthenticated GET /auth/config:
 * "builtin" (Kinema's own sign-in; the CLI needs an API key) or "access"
 * (Cloudflare Access). null when it can't tell: an older server, a host
 * behind Access (which redirects), or no answer within a few seconds.
 */
export async function serverAuthMode(server: string): Promise<"access" | "builtin" | null> {
	try {
		const res = await fetch(`${server}/auth/config`, {
			redirect: "manual",
			signal: AbortSignal.timeout(5000),
		});
		if (!res.ok) return null;
		const body = (await res.json()) as { mode?: unknown };
		return body.mode === "access" || body.mode === "builtin" ? body.mode : null;
	} catch {
		return null;
	}
}

// ---------------------------------------------------------------------------
// Cloudflare Access token via cloudflared

async function run(
	cmd: string[],
	inherit = false,
): Promise<{ code: number; stdout: string; stderr: string }> {
	let proc: Bun.Subprocess<"inherit" | "ignore", "pipe" | "inherit", "pipe" | "inherit">;
	try {
		proc = Bun.spawn(cmd, {
			stdin: inherit ? "inherit" : "ignore",
			stdout: inherit ? "inherit" : "pipe",
			stderr: inherit ? "inherit" : "pipe",
		});
	} catch {
		throw new Error(`${cmd[0]} not found; install it with: brew install cloudflared`);
	}
	const text = (s: unknown) => (s instanceof ReadableStream ? new Response(s).text() : Promise.resolve(""));
	const [stdout, stderr, code] = await Promise.all([text(proc.stdout), text(proc.stderr), proc.exited]);
	return { code, stdout, stderr };
}

const JWT_LINE = /^\s*[\w-]+\.[\w-]+\.[\w-]+\s*$/;

/**
 * Opens the browser for Access sign-in; cloudflared stores the token.
 * cloudflared prints the token itself on stdout when it's done, so stdout is
 * streamed line by line with token lines dropped: the sign-in URL and
 * messages still show, the credential never reaches the terminal or a log.
 */
export async function accessLogin(server: string): Promise<void> {
	let proc: Bun.Subprocess<"inherit", "pipe", "inherit">;
	try {
		proc = Bun.spawn(["cloudflared", "access", "login", server], {
			stdin: "inherit",
			stdout: "pipe",
			stderr: "inherit",
		});
	} catch {
		throw new Error("cloudflared not found; install it with: brew install cloudflared");
	}
	const decoder = new TextDecoder();
	let pending = "";
	const emit = (line: string) => {
		if (!JWT_LINE.test(line)) process.stdout.write(`${line}\n`);
	};
	for await (const chunk of proc.stdout) {
		pending += decoder.decode(chunk, { stream: true });
		const lines = pending.split("\n");
		pending = lines.pop() ?? "";
		for (const line of lines) emit(line);
	}
	if (pending) emit(pending);
	const code = await proc.exited;
	if (code !== 0) throw new Error(`cloudflared access login exited with ${code}`);
}

/** The stored Access token for this app, or null when there is none (or it expired). */
export async function accessToken(server: string): Promise<string | null> {
	const { code, stdout } = await run(["cloudflared", "access", "token", `-app=${server}`]);
	const token = stdout.trim();
	// A JWT is three base64url segments; anything else is an error message.
	return code === 0 && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(token) ? token : null;
}

export type Auth = {
	readonly via: "api_key" | "access" | "none";
	headers(): Promise<Record<string, string>>;
	/** Called after an auth failure; true when a fresh token may help. */
	refresh(): Promise<boolean>;
};

export const noAuth: Auth = { via: "none", headers: async () => ({}), refresh: async () => false };

/** `Authorization: Bearer knm_…`. A key cannot be refreshed. */
export function bearerAuth(key: string): Auth {
	return {
		via: "api_key",
		headers: async () => ({ authorization: `Bearer ${key}` }),
		refresh: async () => false,
	};
}

export function accessAuth(server: string, { interactive }: { interactive: boolean }): Auth {
	let token: string | null = null;
	let refreshedWithLogin = false;
	let inflight: Promise<boolean> | null = null;
	// Concurrent callers share one refresh (and at most one browser login).
	const refresh = (): Promise<boolean> => {
		inflight ??= doRefresh().finally(() => {
			inflight = null;
		});
		return inflight;
	};
	let mode: Promise<"access" | "builtin" | null> | null = null;
	const doRefresh = async (): Promise<boolean> => {
		// A builtin-mode server has no Access in front: cloudflared can't help.
		mode ??= serverAuthMode(server);
		if ((await mode) === "builtin") throw AuthError.builtinNeedsKey(server);
		const previous = token;
		token = await accessToken(server);
		if (token && token !== previous) return true;
		// No stored token, or it expired (Access session duration). Sign in
		// again once per run if someone is at the terminal.
		if (!interactive || refreshedWithLogin) return false;
		refreshedWithLogin = true;
		process.stderr.write(`Opening the browser to sign in to ${server} (Cloudflare Access)\n`);
		await accessLogin(server);
		token = await accessToken(server);
		return token !== null;
	};
	return {
		via: "access",
		async headers() {
			if (!token) await refresh();
			if (!token) throw AuthError.notSignedIn(server, "no Access token");
			return { "cf-access-token": token };
		},
		refresh,
	};
}

// ---------------------------------------------------------------------------
// Client

const RETRYABLE_STATUS = new Set([408, 425, 500, 502, 503, 504]);
const MAX_ATTEMPTS = 6;
/** Wait out a 429 if the server asks for at most this long; otherwise report it. */
const MAX_RETRY_AFTER_S = 60;

export function backoffMs(attempt: number, random: () => number = Math.random): number {
	const base = Math.min(30_000, 1000 * 2 ** (attempt - 1));
	return Math.round(base * (0.5 + random() / 2));
}

/** Retry-After as seconds: delta-seconds or an HTTP date. */
export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
	const text = value?.trim();
	if (!text) return undefined;
	if (/^\d+(\.\d+)?$/.test(text)) return Math.ceil(Number(text));
	const at = Date.parse(text);
	return Number.isNaN(at) ? undefined : Math.max(0, Math.ceil((at - now) / 1000));
}

export type Query = Record<string, string | number | boolean | null | undefined>;

export function queryString(query: Query | undefined): string {
	const params = new URLSearchParams();
	for (const [key, value] of Object.entries(query ?? {})) {
		if (value !== undefined && value !== null) params.set(key, String(value));
	}
	const text = params.toString();
	return text ? `?${text}` : "";
}

export type RequestOptions = {
	/** A JSON body. */
	body?: unknown;
	/** A raw body (the single-request file PUT); sent as is, with these headers. */
	rawBody?: { data: Blob; contentType: string };
	query?: Query;
	/**
	 * Retry network errors and 5xx (429 is always retried). Default: GETs, and
	 * writes that carry an Idempotency-Key (the server replays a finished one).
	 */
	retry?: boolean;
	/** Override the Idempotency-Key (one saved across runs); false sends none. */
	idempotencyKey?: string | false;
	/** If-Match: the etag the write depends on (412 precondition_failed when stale). */
	ifMatch?: string;
	headers?: Record<string, string>;
	/** Milliseconds; null for none (streams). Default 60 s. */
	timeoutMs?: number | null;
	signal?: AbortSignal;
};

export type RawResponse = { status: number; contentType: string; body: unknown };

export type Page = { limit?: number; cursor?: string };
export type UploadPart = z.infer<typeof uploadPartSchema>;
export type ExpandList = readonly string[] | undefined;

const csv = (values: ExpandList) => (values && values.length > 0 ? values.join(",") : undefined);

/**
 * Follows `nextCursor` until the list ends or `max` items are in. Returns the
 * items and the cursor to continue from (null when everything was read).
 */
export async function listAll<T>(
	fetchPage: (cursor: string | undefined) => Promise<ListResponse<T>>,
	{ cursor, max = Number.POSITIVE_INFINITY }: { cursor?: string; max?: number } = {},
): Promise<ListResponse<T>> {
	const data: T[] = [];
	let next: string | null | undefined = cursor;
	do {
		const page = await fetchPage(next ?? undefined);
		data.push(...page.data);
		next = page.nextCursor;
	} while (next && data.length < max);
	return { data, nextCursor: next ?? null };
}

/** Writes that take an Idempotency-Key (the file PUT streams its body and opts out). */
const IDEMPOTENT_METHODS = new Set(["POST", "PATCH", "PUT"]);

export class KinemaApi {
	constructor(
		readonly server: string,
		private readonly auth: Auth,
	) {}

	get via(): Auth["via"] {
		return this.auth.via;
	}

	/**
	 * Sends a request and returns the OK response, handling auth refresh,
	 * retries (network errors and 5xx when `retry`, 429 always, honouring
	 * Retry-After) and errors (ApiError, or AuthError when Access stops it).
	 * Every JSON POST, PATCH and PUT carries an Idempotency-Key, the same on
	 * each retry, so a retry never writes twice.
	 */
	async send(method: string, path: string, opts: RequestOptions = {}): Promise<Response> {
		const idempotencyKey =
			opts.idempotencyKey === false
				? undefined
				: (opts.idempotencyKey ??
					(IDEMPOTENT_METHODS.has(method) && !opts.rawBody ? crypto.randomUUID() : undefined));
		const retry = opts.retry ?? (method === "GET" || idempotencyKey !== undefined);
		const url = `${this.server}${path}${queryString(opts.query)}`;
		let reauthed = false;
		for (let attempt = 1; ; attempt++) {
			let res: Response;
			try {
				const timeout = opts.timeoutMs === null ? undefined : AbortSignal.timeout(opts.timeoutMs ?? 60_000);
				const signal =
					timeout && opts.signal ? AbortSignal.any([timeout, opts.signal]) : (timeout ?? opts.signal);
				const contentType: Record<string, string> = opts.rawBody
					? { "content-type": opts.rawBody.contentType }
					: opts.body === undefined
						? {}
						: { "content-type": "application/json" };
				res = await fetch(url, {
					method,
					redirect: "manual",
					headers: {
						accept: "application/json",
						...contentType,
						...(opts.rawBody ? { "content-length": String(opts.rawBody.data.size) } : {}),
						...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
						...(opts.ifMatch ? { "if-match": quoteEtag(opts.ifMatch) } : {}),
						...opts.headers,
						...(await this.auth.headers()),
					},
					body: opts.rawBody
						? opts.rawBody.data
						: opts.body === undefined
							? undefined
							: JSON.stringify(opts.body),
					signal,
				});
			} catch (error) {
				if (error instanceof AuthError || opts.signal?.aborted) throw error;
				if (!retry || attempt >= MAX_ATTEMPTS) {
					const detail = error instanceof Error ? error.message : String(error);
					throw new Error(`can't reach ${this.server} (${detail})`, { cause: error });
				}
				await Bun.sleep(backoffMs(attempt));
				continue;
			}
			const contentType = res.headers.get("content-type") ?? "";
			// Access answers an unauthenticated request with a redirect to its
			// login page or a 401/403 HTML page, never with our JSON error shape.
			const accessBlocked =
				(res.status >= 300 && res.status < 400) ||
				((res.status === 401 || res.status === 403) && !contentType.includes("application/json"));
			if (accessBlocked || res.status === 401) {
				if (!reauthed && (await this.auth.refresh())) {
					reauthed = true;
					attempt--;
					continue;
				}
				if (accessBlocked) throw this.blocked(res.status);
				throw await toApiError(res, contentType);
			}
			if (res.ok) return res;
			if (res.status === 429) {
				const wait = parseRetryAfter(res.headers.get("retry-after"));
				if (attempt < MAX_ATTEMPTS && (wait ?? 0) <= MAX_RETRY_AFTER_S) {
					const ms = wait === undefined ? backoffMs(attempt) : wait * 1000;
					await res.body?.cancel();
					warn(`rate limited by ${this.server}; retrying in ${Math.ceil(ms / 1000)} s`);
					await Bun.sleep(ms);
					continue;
				}
				const error = await toApiError(res, contentType);
				if (wait !== undefined) error.retryAfterSeconds = wait;
				throw error;
			}
			if (retry && RETRYABLE_STATUS.has(res.status) && attempt < MAX_ATTEMPTS) {
				await res.body?.cancel();
				await Bun.sleep(backoffMs(attempt));
				continue;
			}
			const error = await toApiError(res, contentType);
			// A retry that overtook the first attempt, still running on the server: wait for it.
			if (retry && attempt > 1 && attempt < MAX_ATTEMPTS && error.code === "idempotency_conflict") {
				await Bun.sleep(backoffMs(attempt));
				continue;
			}
			throw error;
		}
	}

	private blocked(status: number): AuthError {
		if (this.auth.via === "api_key") {
			return new AuthError(
				`${this.server} is behind Cloudflare Access, which does not accept API keys (HTTP ${status})`,
				"access_required",
				`API keys work against ${API_SERVER}; drop --server (and KINEMA_SERVER) or set it to that`,
			);
		}
		return AuthError.notSignedIn(this.server, `HTTP ${status}`);
	}

	/** A JSON request; the response body parsed as T. */
	async call<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
		return (await (await this.send(method, path, opts)).json()) as T;
	}

	/** For `kinema api`: JSON when the response is JSON, text otherwise. */
	async raw(method: string, path: string, body?: unknown): Promise<RawResponse> {
		const res = await this.send(method, path, { body });
		const contentType = res.headers.get("content-type") ?? "";
		const text = await res.text();
		let parsed: unknown = text;
		if (contentType.includes("json") && text) parsed = JSON.parse(text);
		return { status: res.status, contentType, body: parsed };
	}

	private request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
		return this.call<T>(method, `/api${path}`, opts);
	}

	// --- Identity

	whoami(): Promise<WhoAmIResponse> {
		return this.request("GET", "/whoami");
	}

	// --- Folders and search

	listFolders(
		query: { parent?: string; ancestor?: string; q?: string; sort?: string; expand?: ExpandList } & Page,
	): Promise<ListResponse<FolderExpanded>> {
		return this.request("GET", "/folders", { query: { ...query, expand: csv(query.expand) } });
	}

	getFolder(folderId: string, expand?: ExpandList): Promise<{ folder: FolderExpanded }> {
		return this.request("GET", `/folders/${enc(folderId)}`, { query: { expand: csv(expand) } });
	}

	createFolder(body: z.input<typeof createFolderBody>): Promise<{ folder: Folder }> {
		return this.request("POST", "/folders", { body: createFolderBody.parse(body) });
	}

	updateFolder(
		folderId: string,
		body: z.input<typeof updateFolderBody>,
		opts: { ifMatch?: string } = {},
	): Promise<{ folder: Folder }> {
		return this.request("PATCH", `/folders/${enc(folderId)}`, {
			body: updateFolderBody.parse(body),
			ifMatch: opts.ifMatch,
		});
	}

	deleteFolder(folderId: string, opts: { dryRun?: boolean } = {}): Promise<DeleteResult> {
		return this.request("DELETE", `/folders/${enc(folderId)}`, {
			query: { dryRun: opts.dryRun || undefined },
			retry: opts.dryRun === true,
		});
	}

	search(
		query: { q: string; types?: string; ancestor?: string; kind?: string; latestOnly?: boolean } & Page,
	): Promise<ListResponse<SearchHit>> {
		return this.request("GET", "/search", { query });
	}

	// --- Videos, versions, variants, links

	listVideos(
		query: {
			folder?: string;
			ancestor?: string;
			kind?: string;
			q?: string;
			stack?: string;
			latestOnly?: boolean;
			sort?: string;
			expand?: ExpandList;
		} & Page,
	): Promise<ListResponse<VideoExpanded>> {
		return this.request("GET", "/videos", { query: { ...query, expand: csv(query.expand) } });
	}

	getVideo(
		videoId: string,
		{ expand, retry = true }: { expand?: ExpandList; retry?: boolean } = {},
	): Promise<{ video: VideoExpanded }> {
		return this.request("GET", `/videos/${enc(videoId)}`, { query: { expand: csv(expand) }, retry });
	}

	createVideo(
		body: z.input<typeof createVideoBody>,
		opts: { idempotencyKey?: string } = {},
	): Promise<{ video: Video }> {
		return this.request("POST", "/videos", {
			body: createVideoBody.parse(body),
			idempotencyKey: opts.idempotencyKey,
		});
	}

	createVersion(
		videoId: string,
		body: z.input<typeof createVersionBody>,
		opts: { idempotencyKey?: string } = {},
	): Promise<{ video: Video }> {
		return this.request("POST", `/videos/${enc(videoId)}/versions`, {
			body: createVersionBody.parse(body),
			idempotencyKey: opts.idempotencyKey,
		});
	}

	createVariant(
		videoId: string,
		body: z.input<typeof createVariantBody>,
		opts: { idempotencyKey?: string } = {},
	): Promise<{ video: Video }> {
		return this.request("POST", `/videos/${enc(videoId)}/variants`, {
			body: createVariantBody.parse(body),
			idempotencyKey: opts.idempotencyKey,
		});
	}

	updateVideo(
		videoId: string,
		body: z.input<typeof updateVideoBody>,
		opts: { ifMatch?: string } = {},
	): Promise<{ video: Video }> {
		return this.request("PATCH", `/videos/${enc(videoId)}`, {
			body: updateVideoBody.parse(body),
			ifMatch: opts.ifMatch,
		});
	}

	deleteVideo(videoId: string, opts: { stack?: boolean; dryRun?: boolean } = {}): Promise<DeleteResult> {
		return this.request("DELETE", `/videos/${enc(videoId)}`, {
			query: { stack: opts.stack || undefined, dryRun: opts.dryRun || undefined },
			retry: opts.dryRun === true,
		});
	}

	listVersions(videoId: string): Promise<ListResponse<VersionGroup>> {
		return this.request("GET", `/videos/${enc(videoId)}/versions`);
	}

	listLinks(videoId: string, page: Page = {}): Promise<ListResponse<Video>> {
		return this.request("GET", `/videos/${enc(videoId)}/links`, { query: page });
	}

	setLinks(videoId: string, videoIds: string[]): Promise<ListResponse<Video>> {
		return this.request("PUT", `/videos/${enc(videoId)}/links`, { body: setLinksBody.parse({ videoIds }) });
	}

	addLink(videoId: string, otherId: string): Promise<ListResponse<Video>> {
		return this.request("POST", `/videos/${enc(videoId)}/links/${enc(otherId)}`);
	}

	removeLink(videoId: string, otherId: string): Promise<ListResponse<Video>> {
		// Removing a link twice is harmless, so it is safe to retry.
		return this.request("DELETE", `/videos/${enc(videoId)}/links/${enc(otherId)}`, { retry: true });
	}

	// --- Comments

	listComments(
		query: {
			video?: string;
			stack?: string;
			folder?: string;
			ancestor?: string;
			status?: "open" | "resolved";
			author?: string;
			mentions?: string;
			q?: string;
			topLevel?: boolean;
			sort?: "-created" | "created" | "time";
			expand?: ExpandList;
		} & Page,
	): Promise<ListResponse<CommentExpanded>> {
		return this.request("GET", "/comments", { query: { ...query, expand: csv(query.expand) } });
	}

	getComment(commentId: string, expand?: ExpandList): Promise<{ comment: CommentExpanded }> {
		return this.request("GET", `/comments/${enc(commentId)}`, { query: { expand: csv(expand) } });
	}

	createComment(body: z.input<typeof createCommentBody>): Promise<{ comment: Comment }> {
		return this.request("POST", "/comments", { body: createCommentBody.parse(body) });
	}

	updateComment(
		commentId: string,
		body: z.input<typeof updateCommentBody>,
		opts: { ifMatch?: string } = {},
	): Promise<{ comment: Comment }> {
		return this.request("PATCH", `/comments/${enc(commentId)}`, {
			body: updateCommentBody.parse(body),
			ifMatch: opts.ifMatch,
		});
	}

	deleteComment(commentId: string, opts: { dryRun?: boolean } = {}): Promise<DeleteResult> {
		return this.request("DELETE", `/comments/${enc(commentId)}`, {
			query: { dryRun: opts.dryRun || undefined },
			retry: opts.dryRun === true,
		});
	}

	// --- Media

	frames(
		videoId: string,
		query: { t?: string | number; count?: number; width?: number },
	): Promise<FramesResponse> {
		return this.request("GET", `/videos/${enc(videoId)}/frames`, { query });
	}

	transcript(videoId: string): Promise<TranscriptResponse> {
		return this.request("GET", `/videos/${enc(videoId)}/transcript`, { query: { format: "json" } });
	}

	download(videoId: string, role: FileRole): Promise<DownloadResponse> {
		return this.request("GET", `/videos/${enc(videoId)}/files/${role}/download`);
	}

	// --- Events

	listEvents(query: {
		cursor?: string;
		types?: string;
		video?: string;
		folder?: string;
		limit?: number;
		wait?: number;
	}): Promise<EventListResponse> {
		return this.request("GET", "/events", { query });
	}

	// --- API keys

	listKeys(page: Page = {}): Promise<ListResponse<ApiKey>> {
		return this.request("GET", "/keys", { query: page });
	}

	createKey(body: z.output<typeof createApiKeyBody>): Promise<ApiKeySecretResponse> {
		return this.request("POST", "/keys", { body });
	}

	rotateKey(keyId: string): Promise<ApiKeySecretResponse> {
		return this.request("POST", `/keys/${enc(keyId)}/rotate`);
	}

	revokeKey(keyId: string): Promise<{ key: ApiKey }> {
		return this.request("DELETE", `/keys/${enc(keyId)}`);
	}

	// --- Webhooks

	listWebhooks(page: Page = {}): Promise<ListResponse<Webhook>> {
		return this.request("GET", "/webhooks", { query: page });
	}

	createWebhook(body: z.output<typeof createWebhookBody>): Promise<WebhookSecretResponse> {
		return this.request("POST", "/webhooks", { body });
	}

	deleteWebhook(webhookId: string): Promise<{ webhook: Webhook }> {
		return this.request("DELETE", `/webhooks/${enc(webhookId)}`);
	}

	testWebhook(webhookId: string): Promise<{ delivery: WebhookDelivery }> {
		return this.request("POST", `/webhooks/${enc(webhookId)}/test`);
	}

	// --- Batch

	batch(body: z.output<typeof batchBody>): Promise<BatchResponse> {
		// Not retried as a whole: each sub-request carries its own idempotencyKey if it needs one.
		return this.request("POST", "/batch", { body, idempotencyKey: false, retry: false });
	}

	// --- Files and uploads. Multipart uploads are addressed by uploadId, which
	// is the storage (R2) multipart upload id: the same id v1 handed out, so a
	// state file saved by the v1 CLI resumes here.

	// --- QC (shared/operations/qc.ts)

	getQc(videoId: string): Promise<{ report: QcReport | null; run: QcRun | null }> {
		return this.request("GET", `/videos/${enc(videoId)}/qc`);
	}

	runQc(videoId: string, body: z.input<typeof runQcBody> = {}): Promise<{ run: QcRun }> {
		return this.request("POST", `/videos/${enc(videoId)}/qc`, { body });
	}

	getQcProfile(): Promise<z.output<typeof qcProfileResponseSchema>> {
		return this.request("GET", "/qc/profile");
	}

	listFiles(videoId: string): Promise<ListResponse<VideoFile>> {
		return this.request("GET", `/videos/${enc(videoId)}/files`);
	}

	startUpload(
		videoId: string,
		role: FileRole,
		body: z.input<typeof startUploadBody>,
	): Promise<{ upload: Upload }> {
		return this.request("POST", `/videos/${enc(videoId)}/files/${role}/uploads`, {
			body: startUploadBody.parse(body),
		});
	}

	listParts(uploadId: string): Promise<ListResponse<UploadPart>> {
		return this.request("GET", `/uploads/${enc(uploadId)}/parts`);
	}

	signParts(
		uploadId: string,
		partNumbers: number[],
	): Promise<{ parts: { partNumber: number; url: string }[] }> {
		return this.request("POST", `/uploads/${enc(uploadId)}/parts`, {
			body: signPartsBody.parse({ partNumbers }),
		});
	}

	completeUpload(
		uploadId: string,
		parts: { partNumber: number; etag: string }[],
		extra: Omit<z.input<typeof completeUploadBody>, "parts"> = {},
	): Promise<{ video: Video }> {
		return this.request("POST", `/uploads/${enc(uploadId)}/complete`, {
			body: completeUploadBody.parse({ ...extra, parts }),
		});
	}

	/** PATCH /videos/:id/files/:role: camera metadata (videos:write) or storage class (admins). */
	updateFile(
		videoId: string,
		role: FileRole,
		body: z.input<typeof updateFileBody>,
	): Promise<{ file: VideoFile; job: unknown }> {
		return this.request("PATCH", `/videos/${enc(videoId)}/files/${role}`, {
			body: updateFileBody.parse(body),
		});
	}

	abortUpload(uploadId: string): Promise<{ video: Video }> {
		return this.request("DELETE", `/uploads/${enc(uploadId)}`, { retry: true });
	}

	/** PUT /videos/:id/files/:role: the whole file (≤ 100 MiB) in one request. */
	putFile(
		videoId: string,
		role: FileRole,
		file: { data: Blob; filename: string; contentType: string; sha256?: string },
	): Promise<{ video: Video }> {
		return this.request("PUT", `/videos/${enc(videoId)}/files/${role}`, {
			rawBody: { data: file.data, contentType: file.contentType },
			query: { filename: file.filename, sha256: file.sha256 },
			// Re-sending replaces an unfinished PUT; the caller decides about retries.
			retry: false,
			timeoutMs: 30 * 60_000,
		});
	}

	importFile(
		videoId: string,
		role: FileRole,
		body: z.input<typeof importFileBody>,
	): Promise<{ video: Video }> {
		return this.request("POST", `/videos/${enc(videoId)}/files/${role}/import`, {
			body: importFileBody.parse(body),
		});
	}
}

function enc(segment: string): string {
	return encodeURIComponent(segment);
}

/** If-Match wants a quoted entity tag; the API's etags are bare. */
function quoteEtag(etag: string): string {
	return etag === "*" || /^(W\/)?".*"$/.test(etag) ? etag : `"${etag}"`;
}

async function toApiError(res: Response, contentType: string): Promise<ApiError> {
	if (contentType.includes("application/json")) {
		const body = (await res.json().catch(() => null)) as Partial<ApiErrorBody> | null;
		if (body?.error) {
			const e = body.error;
			return new ApiError(res.status, e.code, e.message, {
				hint: e.hint ?? null,
				details: e.details ?? null,
				requestId: e.requestId ?? res.headers.get("kinema-request-id"),
			});
		}
	}
	const text = await res.text().catch(() => "");
	return new ApiError(res.status, "http_error", `HTTP ${res.status}: ${text.slice(0, 300)}`, {
		requestId: res.headers.get("kinema-request-id"),
	});
}
