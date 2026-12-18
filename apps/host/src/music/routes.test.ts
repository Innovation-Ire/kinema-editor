import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Hono } from "hono";
import type { Queryable, Row } from "../db/pool.ts";
import { HostError } from "../db/repository.ts";
import type { MediaRepository } from "../media/contracts.ts";
import type { MediaRouteEnv } from "../media/routes.ts";
import { MediaService } from "../media/service.ts";
import { audioFixture, musicFixture } from "./fixtures.ts";
import type { MusicProvenance } from "./import.ts";
import { OpenverseMusic } from "./openverse.ts";
import { createMusicRoutes } from "./routes.ts";

test("callable routes authorize search/import/provenance and persist source/license URLs without exposing local paths", async () => {
	const root = await mkdtemp(join(tmpdir(), "music-routes-"));
	let networkCalls = 0;
	let provenance: Row | undefined;
	const database: Queryable = {
		async query<T extends Row>(sql: string, values: unknown[] = []) {
			assert.equal(values[0], "project");
			assert.equal(values[1], "media");
			if (sql.startsWith("UPDATE host_media")) {
				assert.match(sql, /WHERE project_id=\$1 AND id=\$2 AND kind='original'/);
				provenance = { [String(values[2])]: JSON.parse(String(values[3])) };
				return { rows: [] as T[], rowCount: 1 };
			}
			assert.match(sql, /WHERE project_id=\$1 AND id=\$2/);
			return { rows: [{ provenance, sha256: "fingerprint" }] as unknown as T[], rowCount: 1 };
		},
	};
	const media = new MediaService({
		root: join(root, "media"),
		importRoots: [],
		repository: {
			async put(record) {
				return { ...record, id: "media" };
			},
		} as MediaRepository,
		authorize: async (context: { userId: string }, project: string, action: string) => {
			if (project !== "project" || (context.userId !== "owner" && action !== "read"))
				throw new HostError("forbidden", "Project access denied", 403);
		},
		run: async () =>
			JSON.stringify({
				format: { duration: "2" },
				streams: [{ index: 0, codec_type: "audio", codec_name: "mp3", sample_rate: "48000" }],
			}),
	});
	await media.initialize();
	const options = {
		media,
		database,
		directory: join(root, "staging"),
		catalog: new OpenverseMusic(async (url) => {
			networkCalls++;
			return Response.json(
				String(url).includes("?") ? { results: [musicFixture], page_count: 1 } : musicFixture,
			);
		}),
		request: async () => ({
			status: 200,
			headers: new Headers(),
			body: (async function* () {
				yield audioFixture;
			})(),
			cancel() {},
		}),
	};
	function app(userId?: string) {
		const host = new Hono<MediaRouteEnv>();
		host.use("*", async (c, next) => {
			if (userId) c.set("session", { userId });
			await next();
		});
		host.route("/api/editor", createMusicRoutes(options));
		return host;
	}
	const base = "/api/editor/projects/project/music";
	try {
		assert.equal((await app().request(`${base}/search?q=music`)).status, 401);
		assert.equal(networkCalls, 0);
		assert.equal((await app("owner").request("/api/editor/projects/other/music/search?q=music")).status, 403);
		assert.equal(networkCalls, 0);
		const search = await app("reader").request(`${base}/search?q=music`);
		assert.equal(search.status, 200);
		assert.equal(((await search.json()) as { tracks: unknown[] }).tracks.length, 1);
		const input = {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ id: musicFixture.id }),
		};
		assert.equal((await app("reader").request(`${base}/imports`, input)).status, 403);
		const imported = await app("owner").request(`${base}/imports`, input);
		assert.equal(imported.status, 201);
		const body = (await imported.json()) as { media: Record<string, unknown>; provenance: MusicProvenance };
		assert.equal(body.media.id, "media");
		assert.equal("path" in body.media, false);
		assert.equal("probe" in body.media, false);
		assert.equal(body.provenance.sourceUrl, musicFixture.foreign_landing_url);
		assert.equal(body.provenance.licenseUrl, musicFixture.license_url);
		assert.equal(networkCalls, 2);
		// A new router retrieves database provenance without relying on process cache.
		const read = await app("reader").request(`${base}/imports/media`);
		assert.equal(read.status, 200);
		assert.equal(
			((await read.json()) as { provenance: Record<string, MusicProvenance> }).provenance[musicFixture.id]
				?.license,
			"cc0",
		);
		assert.equal(networkCalls, 2);
		assert.equal(
			(
				await app("owner").request(`${base}/imports`, {
					...input,
					body: JSON.stringify({ id: musicFixture.id, url: "https://evil.org/a.mp3" }),
				})
			).status,
			400,
		);
		assert.equal(networkCalls, 2);
		assert.equal((await app("owner").request(`${base}/imports`, { method: "POST" })).status, 400);
		assert.equal(
			(await app("owner").request(`${base}/imports`, { ...input, body: "x".repeat(1025) })).status,
			413,
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("route forwards Retry-After without leaking upstream failures", async () => {
	const media = {
		options: { authorize: async () => {}, root: "/unused", importRoots: [] },
	} as unknown as MediaService<{ userId: string }>;
	const app = new Hono<MediaRouteEnv>();
	app.use("*", async (c, next) => {
		c.set("session", { userId: "owner" });
		await next();
	});
	app.route(
		"/",
		createMusicRoutes({
			media,
			database: { query: async () => ({ rows: [], rowCount: 0 }) },
			directory: "/unused",
			catalog: new OpenverseMusic(
				async () =>
					new Response("private upstream diagnostics", { status: 429, headers: { "retry-after": "60" } }),
			),
		}),
	);
	const response = await app.request("/projects/project/music/search?q=music");
	assert.equal(response.status, 429);
	assert.equal(response.headers.get("retry-after"), "60");
	assert.doesNotMatch(await response.text(), /private upstream/);
});
