import assert from "node:assert/strict";
import { test } from "node:test";
import { musicFixture } from "./fixtures.ts";
import { boundedJson, MUSIC_API, OpenverseMusic, parseMusicTrack, retryAfterSeconds } from "./openverse.ts";

test("search sends only anonymous CC0 music filters, filters unsafe results, and caches bounded metadata", async () => {
	let calls = 0;
	let now = 1000;
	const client = new OpenverseMusic(
		async (input, init) => {
			calls++;
			const url = new URL(String(input));
			assert.equal(url.origin + url.pathname, MUSIC_API);
			assert.equal(url.searchParams.get("license"), "cc0");
			assert.equal(url.searchParams.has("category"), false);
			assert.equal(url.searchParams.get("page_size"), "20");
			assert.equal(new Headers(init?.headers).has("authorization"), false);
			assert.equal(init?.redirect, "error");
			return Response.json({
				page_count: 2,
				results: [
					musicFixture,
					{ ...musicFixture, license: "by-nc" },
					{ ...musicFixture, url: "https://127.0.0.1/audio.mp3" },
				],
			});
		},
		() => now,
	);
	const first = await client.search(" quiet ");
	assert.equal(first.tracks.length, 1);
	assert.equal(first.nextPage, 2);
	assert.equal(first.tracks[0]?.sourceUrl, musicFixture.foreign_landing_url);
	assert.equal(first.tracks[0]?.licenseUrl, musicFixture.license_url);
	first.tracks.length = 0;
	assert.equal((await client.search("quiet")).tracks.length, 1);
	assert.equal(calls, 1);
	now += 300_001;
	await client.search("quiet");
	assert.equal(calls, 2);
});

test("strict license/version/URL, category, explicit maturity and public URL validation fail closed", () => {
	for (const changes of [
		{ license: "by" },
		{ license: "pdm" },
		{ license: "CC0" },
		{ license_version: "4.0" },
		{ license_url: "https://creativecommons.org/licenses/by/4.0/" },
		{ license_url: "https://creativecommons.org.evil.org/publicdomain/zero/1.0/" },
		{ license_url: "http://creativecommons.org/publicdomain/zero/1.0/" },
		{ license_url: `${musicFixture.license_url}?license=by` },
		{ category: "sound_effect" },
		{ mature: true },
		{ mature: undefined },
		{ url: "http://audio.example.org/a.mp3" },
		{ url: "https://user:secret@audio.example.org/a.mp3" },
		{ url: "https://audio.example.org:8443/a.mp3" },
		{ url: "https://169.254.169.254/a.mp3" },
		{ filetype: "exe" },
	])
		assert.throws(() => parseMusicTrack({ ...musicFixture, ...changes }));
});

test("imports always fetch fresh detail and reject changed license or mismatched ID", async () => {
	let calls = 0;
	const client = new OpenverseMusic(async (input) => {
		calls++;
		assert.equal(String(input), `${MUSIC_API}${musicFixture.id}/`);
		return Response.json(calls === 1 ? musicFixture : { ...musicFixture, license: "by-nc-nd" });
	});
	await client.detail(musicFixture.id);
	await assert.rejects(client.detail(musicFixture.id), { code: "music_license_rejected" });
	assert.equal(calls, 2);
	await assert.rejects(
		new OpenverseMusic(async () =>
			Response.json({ ...musicFixture, id: "46ed6d02-01e6-471e-897f-886e86f7d353" }),
		).detail(musicFixture.id),
		{ code: "music_identity_changed" },
	);
});

test("429 honors Retry-After without retries or new network requests during cooldown", async () => {
	let calls = 0;
	let now = 1000;
	const client = new OpenverseMusic(
		async () => {
			calls++;
			return new Response(null, { status: 429, headers: { "retry-after": "120" } });
		},
		() => now,
	);
	await assert.rejects(client.search("music"), { code: "music_rate_limited", retryAfter: 120 });
	now += 30_000;
	await assert.rejects(client.detail(musicFixture.id), { code: "music_rate_limited", retryAfter: 90 });
	assert.equal(calls, 1);
	assert.equal(retryAfterSeconds(new Date(now + 40_000).toUTCString(), now), 40);
	assert.equal(retryAfterSeconds("invalid", now), 60);
});

test("temporary upstream failure retries only once and bounds simultaneous requests", async () => {
	let calls = 0;
	const client = new OpenverseMusic(async () => {
		calls++;
		return new Response(null, { status: 503 });
	});
	await assert.rejects(client.search("music"), { code: "music_unavailable" });
	assert.equal(calls, 2);
	let release: (() => void) | undefined;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const busy = new OpenverseMusic(async () => {
		await gate;
		return Response.json(musicFixture);
	});
	const first = busy.detail(musicFixture.id),
		second = busy.detail(musicFixture.id);
	await assert.rejects(busy.detail(musicFixture.id), { code: "music_busy" });
	release?.();
	await Promise.all([first, second]);
});

test("invalid inputs never request upstream, abort propagates, and metadata size is bounded", async () => {
	let calls = 0;
	const client = new OpenverseMusic(async (_url, init) => {
		calls++;
		init?.signal?.throwIfAborted();
		return new Response("invalid JSON");
	});
	await assert.rejects(client.search(" "));
	await assert.rejects(client.search("music", 100));
	await assert.rejects(client.detail("../../bad"));
	assert.equal(calls, 0);
	await assert.rejects(client.detail(musicFixture.id, AbortSignal.abort()), { status: 504 });
	assert.equal(calls, 0);
	await assert.rejects(client.detail(musicFixture.id), { status: 502 });
	await assert.rejects(boundedJson(new Response("12345"), 4), { code: "music_response_limit" });
});

test("search cache never grows beyond 32 entries", async () => {
	let calls = 0;
	const client = new OpenverseMusic(async () => {
		calls++;
		return Response.json({ page_count: 1, results: [] });
	});
	for (let i = 0; i < 33; i++) await client.search(`query ${i}`);
	await client.search("query 0");
	assert.equal(calls, 34);
});

test("malformed provider response is an upstream failure, not a bad user query", async () => {
	const client = new OpenverseMusic(async () => Response.json({ unexpected: true }));
	await assert.rejects(client.search("music"), { code: "music_unavailable", status: 502 });
});

test("service-unavailable Retry-After is respected without an immediate retry", async () => {
	let calls = 0;
	const client = new OpenverseMusic(async () => {
		calls++;
		return new Response(null, { status: 503, headers: { "retry-after": "60" } });
	});
	await assert.rejects(client.search("music"), { retryAfter: 60 });
	await assert.rejects(client.search("other music"), { code: "music_rate_limited" });
	assert.equal(calls, 1);
});

test("uncategorized music candidates use duration and title/tags, with identical fresh-detail validation", async () => {
	const candidate = { ...musicFixture, category: null, title: "Evening piano", duration: 45_000 };
	const byTags = { ...candidate, title: "Evening", tags: [{ name: "instrumental" }] };
	assert.equal(parseMusicTrack(candidate).classification, "inferred-from-title-or-tags");
	assert.equal(parseMusicTrack(byTags).classification, "inferred-from-title-or-tags");
	assert.equal(parseMusicTrack(musicFixture).classification, "provider-music");
	for (const bad of [
		{ ...candidate, duration: 29999 },
		{ ...candidate, duration: null },
		{ ...candidate, title: "Door slam" },
		{ ...candidate, category: "sound_effect" },
	])
		assert.throws(() => parseMusicTrack(bad));
	let current = candidate;
	const client = new OpenverseMusic(async (url) =>
		Response.json(
			String(url).includes("?")
				? { page_count: 1, results: [current, { ...current, duration: 2000 }] }
				: current,
		),
	);
	assert.equal((await client.search("piano")).tracks.length, 1);
	assert.equal((await client.detail(candidate.id)).durationMs, 45_000);
	current = { ...candidate, duration: 2000 };
	await assert.rejects(client.detail(candidate.id), { code: "music_license_rejected" });
});

test("Freesound preview quality is explicit and never represented as an original", () => {
	for (const [suffix, quality] of [
		["hq", "preview-hq"],
		["lq", "preview-lq"],
	]) {
		const track = parseMusicTrack({
			...musicFixture,
			source: "freesound",
			category: null,
			url: `https://cdn.freesound.org/previews/123/123456_789-${suffix}.mp3`,
		});
		assert.equal(track.mediaQuality, quality);
		assert.match(track.qualityNotice, /not the original/);
		assert.equal(track.providerTermsUrl, "https://freesound.org/help/tos_web/");
	}
	assert.equal(parseMusicTrack(musicFixture).mediaQuality, "unknown");
	assert.equal(
		parseMusicTrack({ ...musicFixture, url: "https://freesound.org.evil.org/previews/a-hq.mp3" })
			.mediaQuality,
		"unknown",
	);
});

test("provider 403 is a graceful unavailable response with no retry or alternate identity", async () => {
	let calls = 0;
	const client = new OpenverseMusic(async (_url, init) => {
		calls++;
		assert.equal(new Headers(init?.headers).get("user-agent"), "Kinema-Music/1.0");
		return new Response("private upstream denial", { status: 403 });
	});
	await assert.rejects(client.search("piano"), { code: "music_unavailable", status: 502 });
	assert.equal(calls, 1);
});
