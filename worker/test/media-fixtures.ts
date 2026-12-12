// Test fixtures for the media tests: an in-memory fake of the R2 S3 API and the
// Mux REST API behind a stubbed global fetch, a test env with fake credentials,
// helpers that call the full app (auth, key enforcement and the registry's
// response check) with those credentials, and a Hono app that mounts the media
// routers with a fixed user for the processing tests. Nothing here talks to
// real R2 or Mux.
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { vi } from "vitest";
import { SCOPES, type Scope } from "#shared/api.ts";
import { agentMediaRoutes } from "../api/agent-media.ts";
import { filesRoutes } from "../api/files.ts";
import { playbackRoutes } from "../api/playback.ts";
import { app } from "../app.ts";
import { type Db, getDb, type UserRow } from "../db/client.ts";
import { projects, teams, users, videoFiles, videos } from "../db/schema.ts";
import type { AppEnv } from "../http.ts";
import { videoWebhookRoutes } from "../webhooks/video.ts";
import { ADMIN, type CallOptions, call, checkResponse, json, seedApiKey } from "./api-helpers.ts";

export const R2_HOST = "acct.r2.cloudflarestorage.com";
export const BUCKET = "kinema-test";

/** Fake R2 and Mux credentials; R2_ENDPOINT points at FakeCloud. */
export const CLOUD_VARS = {
	R2_ENDPOINT: `https://${R2_HOST}`,
	R2_BUCKET_NAME: BUCKET,
	R2_ACCESS_KEY_ID: "AKIDTEST",
	R2_SECRET_ACCESS_KEY: "test-secret",
	MUX_TOKEN_ID: "mux-token-id",
	MUX_TOKEN_SECRET: "mux-token-secret",
	MUX_WEBHOOK_SECRET: "whsec-test",
	MUX_SIGNING_KEY: "test-kid",
	MUX_PRIVATE_KEY: "",
} satisfies Partial<Env>;

export function makeEnv(overrides: Partial<Env> = {}): Env {
	return { ...env, ...CLOUD_VARS, ...overrides } as Env;
}

/**
 * Calls the full app as `as` (an Access user via the dev bypass) or with a
 * bearer key, with the fake cloud credentials plus `vars`. `json` checks 2xx
 * bodies against the registry, like api-helpers.
 */
export function mediaApi(vars: Partial<Env> = {}) {
	const envOverrides = { ...CLOUD_VARS, ...vars } as Partial<Env>;
	return {
		call: (path: string, options: CallOptions = {}) => call(path, { ...options, envOverrides }),
		json: <T>(path: string, options: CallOptions = {}, status = 200) =>
			json<T>(path, { ...options, envOverrides }, status),
		/** A request with a raw (non-JSON) body, e.g. PUT /videos/:id/files/:role. */
		raw: async (
			path: string,
			init: { method: string; body?: BodyInit; headers?: Record<string, string>; as?: string },
		): Promise<Response> => {
			const ctx = createExecutionContext();
			const res = await app.request(
				`https://localhost${path}`,
				{ method: init.method, body: init.body, headers: init.headers },
				{ ...env, DEV_ACCESS_EMAIL: init.as ?? ADMIN, ...envOverrides },
				ctx,
			);
			await waitOnExecutionContext(ctx);
			if (res.ok && res.headers.get("content-type")?.includes("application/json")) {
				checkResponse(init.method, path, res.status, await res.clone().json());
			}
			return res;
		},
	};
}

/** An API key for `email` with exactly `scopes`; returns the bearer token. */
export async function seedKey(
	email: string,
	scopes: readonly Scope[],
	constraints: { folderIds?: string[] | null } = {},
): Promise<string> {
	return (
		await seedApiKey(email, { scopes, folderIds: constraints.folderIds ?? null, name: "media test key" })
	).token;
}

/** Options for calling the API with a bearer key (on the API host, no dev bypass). */
export function withKey(token: string, options: CallOptions = {}): CallOptions {
	return {
		...options,
		host: "kinema-api.test",
		headers: { authorization: `Bearer ${token}`, ...options.headers },
	};
}

type FakePart = { etag: string; size: number };
/** A text track on a fake asset; `vtt` is what stream.mux.com serves once it's ready. */
export type FakeTextTrack = {
	id: string;
	status: "preparing" | "ready" | "errored" | "skipped";
	languageCode: string;
	name: string;
	textSource: "generated_vod" | "uploaded";
	vtt?: string;
};
type FakeAsset = {
	id: string;
	status: "preparing" | "ready" | "errored";
	playbackId: string;
	passthrough: string;
	tier: string;
	inputUrl: string;
	duration?: number;
	errors?: string[];
	/** The input file's real size, reported by input-info (omitted when unset). */
	inputSize?: { width: number; height: number };
	/** No audio track; generated subtitles come back `skipped`, as Mux reports them. */
	noAudio?: boolean;
	/** Text tracks (generated at ingest or via generate-subtitles); listed once the asset is ready. */
	textTracks?: FakeTextTrack[];
};

/** In-memory R2 + Mux. `install()` stubs global fetch; call `vi.unstubAllGlobals()` after. */
export class FakeCloud {
	uploads = new Map<string, { key: string; parts: Map<number, FakePart>; completed: boolean }>();
	objects = new Set<string>();
	/** Sizes of objects written with a presigned PutObject or a completed multipart upload. */
	objectSizes = new Map<string, number>();
	deletedObjects: string[] = [];
	aborted: string[] = [];
	assets = new Map<string, FakeAsset>();
	deletedAssets: string[] = [];
	r2Requests: Request[] = [];
	muxRequests: Request[] = [];
	/** Requests to stream.mux.com (signed text tracks). */
	streamRequests: Request[] = [];
	listPageSize = 1000;
	private seq = 0;

	install(): void {
		vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
			this.handle(new Request(input as RequestInfo, init)),
		);
	}

	/** What a browser does with a presigned part URL. Size comes from a header to avoid 64 MiB bodies. */
	async putPart(url: string, size: number): Promise<string> {
		const res = await fetch(url, { method: "PUT", headers: { "x-test-size": String(size) } });
		const etag = res.headers.get("etag");
		if (!res.ok || !etag) throw new Error(`part upload failed: ${res.status}`);
		return etag;
	}

	private async handle(req: Request): Promise<Response> {
		const url = new URL(req.url);
		if (url.host === R2_HOST) {
			this.r2Requests.push(req.clone());
			return this.r2(req, url);
		}
		if (url.host === "api.mux.com") {
			this.muxRequests.push(req.clone());
			return this.mux(req, url);
		}
		if (url.host === "stream.mux.com") {
			this.streamRequests.push(req.clone());
			return this.stream(url);
		}
		throw new Error(`unexpected fetch in test: ${req.method} ${req.url}`);
	}

	private keyOf(url: URL): string {
		const prefix = `/${BUCKET}/`;
		if (!url.pathname.startsWith(prefix)) throw new Error(`not path-style: ${url.pathname}`);
		return url.pathname.slice(prefix.length).split("/").map(decodeURIComponent).join("/");
	}

	private async r2(req: Request, url: URL): Promise<Response> {
		const key = this.keyOf(url);
		const q = url.searchParams;
		const presigned = q.has("X-Amz-Signature");
		if (!presigned && !req.headers.get("authorization")?.startsWith("AWS4-HMAC-SHA256")) {
			return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
		}
		const xml = (body: string, status = 200) =>
			new Response(body, { status, headers: { "content-type": "application/xml" } });
		const noSuchUpload = () =>
			xml("<Error><Code>NoSuchUpload</Code><Message>The upload does not exist.</Message></Error>", 404);

		if (req.method === "POST" && q.has("uploads")) {
			const uploadId = `up-${crypto.randomUUID()}`;
			this.uploads.set(uploadId, { key, parts: new Map(), completed: false });
			return xml(
				`<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult><Bucket>${BUCKET}</Bucket><Key>${key}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`,
			);
		}
		const uploadId = q.get("uploadId");
		const upload = uploadId ? this.uploads.get(uploadId) : undefined;
		if (req.method === "PUT" && q.has("partNumber")) {
			if (!upload || upload.completed) return noSuchUpload();
			const partNumber = Number(q.get("partNumber"));
			const etag = `"etag-${partNumber}-${++this.seq}"`;
			upload.parts.set(partNumber, { etag, size: Number(req.headers.get("x-test-size") ?? 0) });
			return new Response(null, { status: 200, headers: { etag } });
		}
		if (req.method === "GET" && uploadId) {
			if (!upload || upload.completed) return noSuchUpload();
			const marker = Number(q.get("part-number-marker") ?? 0);
			const all = [...upload.parts.entries()].sort(([a], [b]) => a - b).filter(([n]) => n > marker);
			const page = all.slice(0, this.listPageSize);
			const truncated = all.length > page.length;
			const parts = page
				.map(
					([n, p]) =>
						`<Part><PartNumber>${n}</PartNumber><LastModified>2026-12-09T00:00:00.000Z</LastModified><ETag>${p.etag.replaceAll('"', "&quot;")}</ETag><Size>${p.size}</Size></Part>`,
				)
				.join("");
			const next = truncated ? `<NextPartNumberMarker>${page.at(-1)?.[0]}</NextPartNumberMarker>` : "";
			return xml(
				`<?xml version="1.0" encoding="UTF-8"?><ListPartsResult><Bucket>${BUCKET}</Bucket><Key>${key}</Key><UploadId>${uploadId}</UploadId><IsTruncated>${truncated}</IsTruncated>${next}${parts}</ListPartsResult>`,
			);
		}
		if (req.method === "POST" && uploadId) {
			if (!upload || upload.completed) return noSuchUpload();
			const body = await req.text();
			const listed = [...body.matchAll(/<PartNumber>(\d+)<\/PartNumber><ETag>([^<]+)<\/ETag>/g)];
			for (const [, n, etag] of listed) {
				if (upload.parts.get(Number(n))?.etag !== etag) {
					// S3 reports this with a 200 + <Error> body in some cases; mimic that.
					return xml(
						"<Error><Code>InvalidPart</Code><Message>One or more parts were not found.</Message></Error>",
					);
				}
			}
			upload.completed = true;
			this.objects.add(key);
			this.objectSizes.set(
				key,
				[...upload.parts.values()].reduce((sum, part) => sum + part.size, 0),
			);
			return xml(
				`<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult><Key>${key}</Key></CompleteMultipartUploadResult>`,
			);
		}
		if (req.method === "DELETE" && uploadId) {
			if (!upload) return noSuchUpload();
			this.uploads.delete(uploadId);
			this.aborted.push(uploadId);
			return new Response(null, { status: 204 });
		}
		// Whole objects (PutObject, HeadObject, DeleteObject): comment attachments.
		if (req.method === "PUT" && !uploadId) {
			this.objects.add(key);
			this.objectSizes.set(key, Number(req.headers.get("x-test-size") ?? 0));
			return new Response(null, { status: 200, headers: { etag: `"etag-object-${++this.seq}"` } });
		}
		if (req.method === "HEAD" && !uploadId) {
			const size = this.objectSizes.get(key);
			if (size === undefined) return new Response(null, { status: 404 });
			return new Response(null, { status: 200, headers: { "content-length": String(size) } });
		}
		if (req.method === "DELETE" && !uploadId) {
			this.objects.delete(key);
			this.objectSizes.delete(key);
			this.deletedObjects.push(key);
			return new Response(null, { status: 204 });
		}
		throw new Error(`unhandled R2 request: ${req.method} ${req.url}`);
	}

	private assetJson(a: FakeAsset) {
		return {
			id: a.id,
			status: a.status,
			duration: a.status === "ready" ? (a.duration ?? 12.5) : undefined,
			passthrough: a.passthrough,
			max_resolution_tier: a.tier,
			playback_ids: [{ id: a.playbackId, policy: "signed" }],
			tracks:
				a.status === "ready"
					? [
							{
								id: `video-${a.id}`,
								type: "video",
								max_width: 1920,
								max_height: 1080,
								max_frame_rate: 23.976,
							},
							...(a.noAudio
								? []
								: [{ id: this.audioTrackId(a.id), type: "audio", max_channels: 2, primary: true }]),
							...(a.textTracks ?? []).map((t) => ({
								id: t.id,
								type: "text",
								text_type: "subtitles",
								text_source: t.textSource,
								language_code: t.languageCode,
								name: t.name,
								status: a.noAudio && t.textSource === "generated_vod" ? "skipped" : t.status,
							})),
						]
					: [],
			errors: a.errors ? { type: "invalid_input", messages: a.errors } : undefined,
		};
	}

	private async mux(req: Request, url: URL): Promise<Response> {
		const expectedAuth = `Basic ${btoa("mux-token-id:mux-token-secret")}`;
		if (req.headers.get("authorization") !== expectedAuth) return new Response("{}", { status: 401 });
		const json = (body: unknown, status = 200) => Response.json(body, { status });
		const match =
			/^\/video\/v1\/assets(?:\/([^/]+))?(?:(\/input-info)|\/tracks\/([^/]+)\/(generate-subtitles))?$/.exec(
				url.pathname,
			);
		if (!match) throw new Error(`unhandled Mux request: ${req.method} ${req.url}`);
		const [, id, inputInfo, trackId, generate] = match;
		if (req.method === "POST" && !id) {
			const body = (await req.json()) as {
				inputs: { url: string; generated_subtitles?: { language_code: string; name: string }[] }[];
				passthrough: string;
				max_resolution_tier: string;
				playback_policies: string[];
				video_quality: string;
			};
			// Unique across tests: D1 state is shared within a test file.
			const n = crypto.randomUUID();
			const asset: FakeAsset = {
				id: `asset-${n}`,
				status: "preparing",
				playbackId: `pb-${n}`,
				passthrough: body.passthrough,
				tier: body.max_resolution_tier,
				inputUrl: body.inputs[0]?.url ?? "",
				textTracks: (body.inputs[0]?.generated_subtitles ?? []).map((g, i) => ({
					id: `text-${n}-${i}`,
					status: "preparing",
					languageCode: g.language_code,
					name: g.name,
					textSource: "generated_vod",
				})),
			};
			this.assets.set(asset.id, asset);
			return json({ data: this.assetJson(asset) }, 201);
		}
		const asset = id ? this.assets.get(id) : undefined;
		if (!asset) return json({ error: { type: "not_found", messages: ["Asset not found"] } }, 404);
		if (req.method === "POST" && generate) {
			if (asset.status !== "ready" || asset.noAudio || trackId !== this.audioTrackId(asset.id)) {
				return json({ error: { type: "invalid_parameters", messages: ["Not an audio track"] } }, 400);
			}
			const body = (await req.json()) as { generated_subtitles: { language_code: string; name: string }[] };
			const added = body.generated_subtitles.map((g, i) => ({
				id: `text-${crypto.randomUUID()}-${i}`,
				status: "preparing" as const,
				languageCode: g.language_code,
				name: g.name,
				textSource: "generated_vod" as const,
			}));
			asset.textTracks = [...(asset.textTracks ?? []), ...added];
			return json({ data: added.map((t) => ({ id: t.id, type: "text", status: t.status })) }, 201);
		}
		if (req.method === "GET" && inputInfo) {
			return json({
				data: [
					{
						settings: { url: asset.inputUrl },
						file: { tracks: [{ type: "video", encoding: "h264", ...asset.inputSize }] },
					},
				],
			});
		}
		if (req.method === "GET") return json({ data: this.assetJson(asset) });
		if (req.method === "DELETE") {
			this.assets.delete(asset.id);
			this.deletedAssets.push(asset.id);
			return new Response(null, { status: 204 });
		}
		throw new Error(`unhandled Mux request: ${req.method} ${req.url}`);
	}

	audioTrackId(assetId: string): string {
		return `audio-${assetId}`;
	}

	/** stream.mux.com: `/{playbackId}/text/{trackId}.vtt?token=` for a ready text track. */
	private stream(url: URL): Response {
		const match = /^\/([^/]+)\/text\/([^/]+)\.vtt$/.exec(url.pathname);
		if (!match || !url.searchParams.get("token")) return new Response("Forbidden", { status: 403 });
		const [, playbackId, trackId] = match;
		const asset = [...this.assets.values()].find((a) => a.playbackId === playbackId);
		const track = asset?.textTracks?.find((t) => t.id === trackId);
		if (!track || track.status !== "ready" || track.vtt === undefined) {
			return new Response("Not found", { status: 404 });
		}
		return new Response(track.vtt, { headers: { "content-type": "text/vtt" } });
	}

	/** Mux finishing an asset's generated subtitles. */
	finishSubtitles(assetId: string, vtt: string, status: FakeTextTrack["status"] = "ready"): void {
		const asset = this.assets.get(assetId);
		if (!asset) throw new Error(`no asset ${assetId}`);
		for (const track of asset.textTracks ?? []) {
			if (track.textSource !== "generated_vod") continue;
			track.status = status;
			track.vtt = vtt;
		}
	}

	/** Mux finishing an asset. */
	finish(assetId: string, outcome: "ready" | "errored" = "ready"): void {
		const asset = this.assets.get(assetId);
		if (!asset) throw new Error(`no asset ${assetId}`);
		asset.status = outcome;
		if (outcome === "errored") asset.errors = ["Input file is corrupt"];
	}
}

// ---------------------------------------------------------------------------
// DB seeding

export type Seeded = { db: Db; user: UserRow; teamId: string; projectId: string };

export async function seed(testEnv: Env, role: UserRow["role"] = "member"): Promise<Seeded> {
	const db = getDb(testEnv);
	const now = Date.now();
	const suffix = crypto.randomUUID();
	const user: UserRow = {
		id: `user-${suffix}`,
		email: `${suffix}@example.com`,
		name: "Tester",
		avatarUrl: null,
		role,
		createdAt: now,
		removedAt: null,
	};
	await db.insert(users).values(user).run();
	const teamId = `team-${suffix}`;
	await db
		.insert(teams)
		.values({ id: teamId, name: "Team", slug: `team-${suffix}`, createdAt: now })
		.run();
	const projectId = `project-${suffix}`;
	await db
		.insert(projects)
		.values({ id: projectId, teamId, name: "Project", createdAt: now, updatedAt: now })
		.run();
	return { db, user, teamId, projectId };
}

export async function seedVideo(
	s: Seeded,
	overrides: Partial<typeof videos.$inferInsert> = {},
): Promise<typeof videos.$inferSelect> {
	const now = Date.now();
	const id = overrides.id ?? `video-${crypto.randomUUID()}`;
	const row = await s.db
		.insert(videos)
		.values({
			id,
			projectId: s.projectId,
			kind: "raw",
			title: "C0143",
			status: "uploading",
			resolutionTier: "1080p",
			versionStackId: id,
			versionNumber: 1,
			uploadedById: s.user.id,
			createdAt: now,
			updatedAt: now,
			...overrides,
		})
		.returning()
		.get();
	return row;
}

export async function seedReadyFile(
	s: Seeded,
	videoId: string,
	role: "source" | "proxy",
	overrides: Partial<typeof videoFiles.$inferInsert> = {},
): Promise<void> {
	await s.db
		.insert(videoFiles)
		.values({
			videoId,
			role,
			status: "ready",
			key: `raw/${videoId}/${role}/${role}.mp4`,
			filename: `${role}.mp4`,
			contentType: "video/mp4",
			sizeBytes: 1000,
			updatedAt: Date.now(),
			...overrides,
		})
		.run();
}

// ---------------------------------------------------------------------------
// HTTP

export function testApp(user: UserRow): Hono<AppEnv> {
	const app = new Hono<AppEnv>();
	app.onError((err, c) => {
		if (err instanceof HTTPException) {
			const cause = err.cause as { code?: string } | undefined;
			return c.json({ error: { code: cause?.code ?? "error", message: err.message } }, err.status);
		}
		throw err;
	});
	app.route("/webhooks/mux", videoWebhookRoutes);
	app.use("/api/*", async (c, next) => {
		c.set("user", user);
		c.set("db", getDb(c.env));
		// An Access user: every scope, no key constraints.
		c.set("principal", { user, key: null, effectiveScopes: new Set(SCOPES), constraints: null });
		await next();
	});
	app.route("/api", filesRoutes);
	app.route("/api", playbackRoutes);
	app.route("/api", agentMediaRoutes);
	return app;
}

export async function hmacHex(secret: string, payload: string): Promise<string> {
	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
	return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A Mux-style signed webhook request. */
export async function signedWebhook(
	body: unknown,
	secret = "whsec-test",
	timestampSeconds = Math.floor(Date.now() / 1000),
): Promise<RequestInit> {
	const raw = JSON.stringify(body);
	const sig = await hmacHex(secret, `${timestampSeconds}.${raw}`);
	return {
		method: "POST",
		body: raw,
		headers: { "content-type": "application/json", "mux-signature": `t=${timestampSeconds},v1=${sig}` },
	};
}
