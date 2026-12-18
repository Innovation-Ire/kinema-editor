import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { MediaRecord, MediaRepository } from "../media/contracts.ts";
import { MediaService } from "../media/service.ts";
import { audioFixture, musicFixture } from "./fixtures.ts";
import { MusicImporter, type MusicProvenance } from "./import.ts";
import { OpenverseMusic } from "./openverse.ts";
import type { AudioRequest, AudioResponse } from "./transport.ts";

function response(bytes = audioFixture, status = 200, headers: Record<string, string> = {}): AudioResponse {
	return {
		status,
		headers: new Headers(headers),
		body: (async function* () {
			yield bytes;
		})(),
		cancel() {},
	};
}
async function setup(
	request: AudioRequest = async () => response(),
	metadata: () => unknown = () => musicFixture,
	persist?: MediaRepository["put"],
) {
	const root = await mkdtemp(join(tmpdir(), "music-import-"));
	const records: MediaRecord[] = [],
		saved: MusicProvenance[] = [];
	let catalogCalls = 0;
	const repository = {
		async put(record: MediaRecord, beforeCommit?: () => Promise<void>) {
			await beforeCommit?.();
			if (persist) return persist(record, beforeCommit);
			records.push(record);
			saved.push(record.musicProvenance?.[musicFixture.id] as MusicProvenance);
			return record;
		},
	} as MediaRepository;
	const media = new MediaService({
		root: join(root, "media"),
		importRoots: [],
		repository,
		authorize: async (context: string) => {
			if (context !== "owner") throw new Error("forbidden");
		},
		run: async () =>
			JSON.stringify({
				format: { duration: "2" },
				streams: [{ index: 0, codec_type: "audio", codec_name: "mp3", sample_rate: "48000", duration: "2" }],
			}),
	});
	await media.initialize();
	const directory = join(root, "staging");
	const importer = new MusicImporter({
		catalog: new OpenverseMusic(async () => {
			catalogCalls++;
			return Response.json(metadata());
		}),
		media,
		directory,
		request,
	});
	return {
		importer,
		root,
		records,
		saved,
		directory,
		catalogCalls: () => catalogCalls,
		cleanup: () => rm(root, { recursive: true, force: true }),
	};
}
test("fresh licensed import uses validated content-addressed media ingest and records provenance", async () => {
	const env = await setup();
	try {
		const result = await env.importer.import("owner", "project", musicFixture.id);
		assert.equal(env.catalogCalls(), 1);
		assert.deepEqual(await readFile(result.record.path), audioFixture);
		assert.equal(result.record.descriptor.hasAudio, true);
		assert.equal(result.record.descriptor.durationFrames, 96000);
		assert.equal(env.saved[0]?.sourceUrl, musicFixture.foreign_landing_url);
		assert.equal(env.saved[0]?.audioUrl, musicFixture.url);
		assert.equal(env.saved[0]?.licenseUrl, musicFixture.license_url);
		assert.equal(env.saved[0]?.catalog, "openverse");
		assert.match(env.saved[0]?.notice ?? "", /not legal clearance/);
		assert.deepEqual(await readdir(env.directory), []);
	} finally {
		await env.cleanup();
	}
});

test("authorization and refreshed license are checked before any media download", async () => {
	let downloads = 0;
	const env = await setup(
		async () => {
			downloads++;
			return response();
		},
		() => ({ ...musicFixture, license: "by-nc" }),
	);
	try {
		await assert.rejects(env.importer.import("guest", "project", musicFixture.id), /forbidden/);
		assert.equal(env.catalogCalls(), 0);
		await assert.rejects(env.importer.import("owner", "project", musicFixture.id), {
			code: "music_license_rejected",
		});
		assert.equal(downloads, 0);
		assert.equal(env.records.length, 0);
	} finally {
		await env.cleanup();
	}
});

test("every redirect is revalidated, credentials are never sent, and redirect count is bounded", async () => {
	let downloads = 0;
	const env = await setup(async (url) => {
		downloads++;
		assert.equal(url, musicFixture.url);
		return response(Buffer.alloc(0), 302, { location: "https://169.254.169.254/latest/meta-data" });
	});
	try {
		await assert.rejects(env.importer.import("owner", "project", musicFixture.id), {
			code: "invalid_music_url",
		});
		assert.equal(downloads, 1);
		assert.deepEqual(await readdir(env.directory), []);
	} finally {
		await env.cleanup();
	}
	let redirects = 0;
	const loop = await setup(async () => {
		redirects++;
		return response(Buffer.alloc(0), 302, { location: musicFixture.url });
	});
	try {
		await assert.rejects(loop.importer.import("owner", "project", musicFixture.id), {
			code: "music_redirect_limit",
		});
		assert.equal(redirects, 4);
	} finally {
		await loop.cleanup();
	}
});

test("download bounds reject oversized declarations, stream overflow, truncation and disguised media", async () => {
	const cases: [() => AudioResponse, string][] = [
		[() => response(audioFixture, 200, { "content-length": "104857601" }), "music_size_limit"],
		[() => response(audioFixture, 200, { "content-length": "99" }), "music_truncated"],
		[() => response(audioFixture, 200, { "content-encoding": "gzip" }), "music_encoding"],
		[() => response(Buffer.from("<html>not audio</html>")), "invalid_signature"],
		[
			() => ({
				...response(),
				body: (async function* () {
					const chunk = Buffer.alloc(1024 * 1024);
					for (let i = 0; i < 101; i++) yield chunk;
				})(),
			}),
			"music_size_limit",
		],
	];
	for (const [make, code] of cases) {
		const env = await setup(async () => make());
		try {
			await assert.rejects(env.importer.import("owner", "project", musicFixture.id), { code });
			assert.equal(env.records.length, 0);
			assert.equal(env.saved.length, 0);
			assert.deepEqual(await readdir(env.directory), []);
		} finally {
			await env.cleanup();
		}
	}
});

test("audio source 429 never retries and enforces cooldown before fresh metadata or another download", async () => {
	let downloads = 0;
	const env = await setup(async () => {
		downloads++;
		return response(Buffer.alloc(0), 429, { "retry-after": "120" });
	});
	try {
		await assert.rejects(env.importer.import("owner", "project", musicFixture.id), {
			code: "music_rate_limited",
			retryAfter: 120,
		});
		await assert.rejects(env.importer.import("owner", "project", musicFixture.id), {
			code: "music_rate_limited",
		});
		assert.equal(downloads, 1);
		assert.equal(env.catalogCalls(), 1);
	} finally {
		await env.cleanup();
	}
});

test("mid-stream abort removes staging bytes and does not publish a media row", async () => {
	const controller = new AbortController();
	const env = await setup(async () => ({
		...response(),
		body: (async function* () {
			yield audioFixture;
			controller.abort();
			yield audioFixture;
		})(),
	}));
	try {
		await assert.rejects(env.importer.import("owner", "project", musicFixture.id, controller.signal), {
			code: "music_timeout",
		});
		assert.equal(env.records.length, 0);
		assert.deepEqual(await readdir(env.directory), []);
	} finally {
		await env.cleanup();
	}
});

test("import concurrency is capped at two without an unbounded waiting queue", async () => {
	let release: (() => void) | undefined;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const env = await setup(async () => {
		await gate;
		return response();
	});
	try {
		const first = env.importer.import("owner", "project", musicFixture.id);
		const second = env.importer.import("owner", "project", musicFixture.id);
		await assert.rejects(env.importer.import("owner", "project", musicFixture.id), { code: "music_busy" });
		release?.();
		await Promise.all([first, second]);
		assert.equal(env.catalogCalls(), 2);
	} finally {
		release?.();
		await env.cleanup();
	}
});

test("uncategorized music preview imports preserve quality and provider terms in provenance", async () => {
	const env = await setup(
		async () => response(),
		() => ({
			...musicFixture,
			category: null,
			source: "freesound",
			title: "Piano music",
			url: "https://cdn.freesound.org/previews/123/123456_789-hq.mp3",
		}),
	);
	try {
		const result = await env.importer.import("owner", "project", musicFixture.id);
		assert.equal(result.provenance.classification, "inferred-from-title-or-tags");
		assert.equal(result.provenance.mediaQuality, "preview-hq");
		assert.equal(env.saved[0]?.providerTermsUrl, "https://freesound.org/help/tos_web/");
		assert.match(env.saved[0]?.qualityNotice ?? "", /not the original/);
	} finally {
		await env.cleanup();
	}
});

test("durable import guard is checked before metadata/network and before promotion", async () => {
	let downloads = 0;
	let revoked = false;
	const env = await setup(async () => {
		downloads++;
		revoked = true;
		return response();
	});
	try {
		await assert.rejects(
			env.importer.import("owner", "project", musicFixture.id, undefined, async () => {
				throw new Error("durable denied");
			}),
			/durable denied/,
		);
		assert.equal(env.catalogCalls(), 0);
		assert.equal(downloads, 0);
		await assert.rejects(
			env.importer.import("owner", "project", musicFixture.id, undefined, async () => {
				if (revoked) throw new Error("consent revoked");
			}),
			/consent revoked/,
		);
		assert.equal(downloads, 1);
		assert.equal(env.records.length, 0);
		assert.equal(env.saved.length, 0);
		assert.deepEqual(await readdir(env.directory), []);
	} finally {
		await env.cleanup();
	}
});

test("provenance persistence failure never publishes an original or removes preexisting dedup media", async () => {
	let preexisting: MediaRecord | undefined;
	for (const existing of [false, true]) {
		let puts = 0;
		const published: MediaRecord[] = preexisting && existing ? [preexisting] : [];
		const before = structuredClone(published);
		const env = await setup(
			async () => response(),
			() => musicFixture,
			async (record) => {
				puts++;
				assert.equal(record.musicProvenance?.[musicFixture.id]?.licenseUrl, musicFixture.license_url);
				preexisting = { ...record, musicProvenance: { previous: { license: "cc0" } } };
				throw new Error("provenance database failure");
			},
		);
		try {
			await assert.rejects(
				env.importer.import("owner", "project", musicFixture.id),
				/provenance database failure/,
			);
			assert.equal(puts, 1);
			assert.equal(env.records.length, 0);
			assert.deepEqual(published, before);
			assert.deepEqual(await readdir(env.directory), []);
		} finally {
			await env.cleanup();
		}
	}
});

test("late authorization denial at atomic publication leaves no selectable music", async () => {
	let publishing = false;
	const published: MediaRecord[] = [];
	const env = await setup(
		async () => response(),
		() => musicFixture,
		async (record, beforeCommit) => {
			publishing = true;
			await beforeCommit?.();
			published.push(record);
			return record;
		},
	);
	try {
		await assert.rejects(
			env.importer.import("owner", "project", musicFixture.id, undefined, async () => {
				if (publishing) throw new Error("late authorization revoked");
			}),
			/late authorization revoked/,
		);
		assert.equal(published.length, 0);
		assert.equal(env.records.length, 0);
	} finally {
		await env.cleanup();
	}
});
