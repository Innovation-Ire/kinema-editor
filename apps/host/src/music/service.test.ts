import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Queryable } from "../db/pool.ts";
import type { MediaRecord, MediaRepository } from "../media/contracts.ts";
import { MediaService } from "../media/service.ts";
import { audioFixture, musicFixture } from "./fixtures.ts";
import { OpenverseMusic } from "./openverse.ts";
import { createMusicService, sharedMusicService } from "./service.ts";

test("HTTP and agent share catalog/import limits per host media instance", () => {
	const media = new MediaService({
		root: "/unused/media",
		importRoots: [],
		repository: {} as MediaRepository,
		authorize: async () => {},
		run: async () => "",
	});
	const database: Queryable = { query: async () => ({ rows: [], rowCount: 0 }) };
	const agent = sharedMusicService({ media, database });
	const http = sharedMusicService({ media, database, directory: "/unused/music-staging" });
	assert.equal(agent, http);
	assert.equal(agent.catalog, http.catalog);
	assert.equal(agent.importer, http.importer);
});

test("shared service selected import persists the same source/license/preview provenance used by HTTP", async () => {
	const root = await mkdtemp(join(tmpdir(), "music-service-"));
	const writes: MediaRecord[] = [];
	const database: Queryable = {
		query: async () => {
			throw new Error("No separate provenance update allowed");
		},
	};
	const media = new MediaService({
		root: join(root, "media"),
		importRoots: [],
		repository: {
			put: async (record: MediaRecord, beforeCommit?: () => Promise<void>) => {
				await beforeCommit?.();
				writes.push(record);
				return record;
			},
		} as MediaRepository,
		authorize: async () => {},
		run: async () =>
			JSON.stringify({
				format: { duration: "60" },
				streams: [{ index: 0, codec_type: "audio", codec_name: "mp3", sample_rate: "48000" }],
			}),
	});
	await media.initialize();
	let guards = 0;
	const service = createMusicService({
		media,
		database,
		catalog: new OpenverseMusic(async () =>
			Response.json({
				...musicFixture,
				source: "freesound",
				url: "https://cdn.freesound.org/previews/123/123456_789-hq.mp3",
			}),
		),
		request: async () => ({
			status: 200,
			headers: new Headers(),
			body: (async function* () {
				yield audioFixture;
			})(),
			cancel() {},
		}),
	});
	try {
		const result = await service.importer.import(
			{},
			"project",
			musicFixture.id,
			new AbortController().signal,
			async () => {
				guards++;
			},
		);
		assert.deepEqual(await readFile(result.record.path), audioFixture);
		assert.equal(writes.length, 1);
		assert.equal(writes[0]?.id, result.record.id);
		const provenance = writes[0]?.musicProvenance?.[musicFixture.id];
		assert.ok(provenance);
		assert.equal(provenance.mediaQuality, "preview-hq");
		assert.equal(provenance.sourceUrl, musicFixture.foreign_landing_url);
		assert.equal(provenance.licenseUrl, musicFixture.license_url);
		assert.ok(guards >= 5);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
