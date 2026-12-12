// Conform maps (GET /folders/:id/conform, POST /conform) and Mux MP4 proxies
// (POST /conform/proxies): clip metadata from camera sidecars, proxy file vs
// rendition, signed URLs, CSV/ALE output, paging, scopes and key
// constraints. Mux is a stubbed fetch; nothing leaves the test.
import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConformMap } from "#shared/operations/conform.ts";
import { aleFps, aleVideoFormat, conformAle } from "../conform/formats.ts";
import { getDb } from "../db/client.ts";
import { proxyRenditions } from "../db/schema/conform.ts";
import { videoFiles, videos } from "../db/schema.ts";
import { renditionStateOf } from "../mux/client.ts";
import { ADMIN, resetTables, seedFolder, seedVideo, setup } from "./api-helpers.ts";
import { mediaApi, seedKey, withKey } from "./media-fixtures.ts";

let privateKeyPem: string;

beforeAll(async () => {
	const pair = (await crypto.subtle.generateKey(
		{
			name: "RSASSA-PKCS1-v1_5",
			modulusLength: 2048,
			publicExponent: new Uint8Array([1, 0, 1]),
			hash: "SHA-256",
		},
		true,
		["sign", "verify"],
	)) as CryptoKeyPair;
	const pkcs8 = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
	let binary = "";
	for (const b of pkcs8) binary += String.fromCharCode(b);
	privateKeyPem = `-----BEGIN PRIVATE KEY-----\n${btoa(binary)}\n-----END PRIVATE KEY-----\n`;
});

beforeEach(resetTables);
afterEach(() => vi.unstubAllGlobals());

const api = () => mediaApi({ MUX_PRIVATE_KEY: privateKeyPem, MUX_SIGNING_KEY: "kid-conform" });

const C0040 = {
	source: "sony_xml",
	clipName: "C0040",
	startTimecode: "00:18:40:00",
	timecodeRate: 24,
	dropFrame: false,
	frameRate: 24000 / 1001,
	durationFrames: 5112,
	cameraModel: "ILME-FX3A",
	videoCodec: "AVC_3840_2160_H422IP@L51",
	width: 3840,
	height: 2160,
};

/** A team with Footage/{Day 1, Day 2}, raw clips with camera metadata, and a cut. */
async function world() {
	const { team } = await setup();
	const root = await seedFolder(team.id, "Footage");
	const day1 = await seedFolder(team.id, "Day 1", root);
	const day2 = await seedFolder(team.id, "Day 2", root);
	const other = await seedFolder(team.id, "Elsewhere");
	const c40 = await seedVideo(day1, {
		kind: "raw",
		title: "C0040",
		durationSeconds: 213.213,
		frameRate: 23.976,
		muxAssetId: "asset-40",
		muxPlaybackId: "pb-40",
	});
	const c41 = await seedVideo(day2, {
		kind: "raw",
		title: "C0041",
		durationSeconds: 10,
		frameRate: 25,
		muxAssetId: "asset-41",
		muxPlaybackId: "pb-41",
	});
	const cut = await seedVideo(root, {
		kind: "cut",
		title: "Launch v1",
		muxAssetId: "asset-cut",
		muxPlaybackId: "pb-cut",
	});
	const hidden = await seedVideo(other, {
		kind: "raw",
		title: "Hidden",
		muxAssetId: "asset-h",
		muxPlaybackId: "pb-h",
	});
	return { team, root, day1, day2, other, c40, c41, cut, hidden };
}

/** Sets both file rows of one video. */
async function setFiles(
	videoId: string,
	source: string | null,
	proxy: string | null,
	camera: unknown = null,
) {
	const db = getDb(env);
	const proxyRow = proxy
		? {
				status: "ready" as const,
				key: `raw/${videoId}/proxy/${proxy}`,
				filename: proxy,
				sizeBytes: 100,
				camera: null,
			}
		: { status: "missing" as const, key: null, filename: null, sizeBytes: null, camera: null };
	const sourceRow = source
		? {
				status: "ready" as const,
				key: `raw/${videoId}/source/${source}`,
				filename: source,
				sizeBytes: 1000,
				camera,
			}
		: { status: "missing" as const, key: null, filename: null, sizeBytes: null, camera: null };
	await db.delete(videoFiles).where(eq(videoFiles.videoId, videoId)).run();
	await db.insert(videoFiles).values([
		{ videoId, role: "source", updatedAt: Date.now(), ...sourceRow },
		{ videoId, role: "proxy", updatedAt: Date.now(), ...proxyRow },
	]);
}

async function seeded() {
	const w = await world();
	await setFiles(w.c40, "C0040.MP4", "C0040_proxy.mov", C0040);
	await setFiles(w.c41, "A001C041.MXF", null);
	await setFiles(w.cut, "launch.mov", null);
	await setFiles(w.hidden, "H.MP4", null);
	return w;
}

/** A stub Mux: assets with static rendition files; records POSTs. */
function stubMux(
	files: Record<
		string,
		{ name: string; ext: string; status: string; filesize?: string; width?: number; height?: number }[]
	>,
) {
	const posts: { assetId: string; body: unknown }[] = [];
	vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
		if (url.hostname !== "api.mux.com") throw new Error(`unexpected fetch ${url.href}`);
		const match = /^\/video\/v1\/assets\/([^/]+)(\/static-renditions)?$/.exec(url.pathname);
		if (!match?.[1]) return new Response("{}", { status: 404 });
		const assetId = decodeURIComponent(match[1]);
		if (init?.method === "POST" && match[2]) {
			const body = JSON.parse(String(init.body)) as { resolution: string };
			posts.push({ assetId, body });
			files[assetId] = [
				...(files[assetId] ?? []),
				{ name: `${body.resolution}.mp4`, ext: "mp4", status: "preparing" },
			];
			return Response.json(
				{ data: { name: `${body.resolution}.mp4`, status: "preparing" } },
				{ status: 201 },
			);
		}
		if (!(assetId in files)) return new Response('{"error":{"messages":["not found"]}}', { status: 404 });
		return Response.json({
			data: { id: assetId, status: "ready", static_renditions: { files: files[assetId] } },
		});
	});
	return { posts, files };
}

describe("GET /folders/:folderId/conform", () => {
	it("maps raw clips in the subtree with camera timecode, checksums and signed proxies", async () => {
		const w = await seeded();
		stubMux({});
		const map = await api().json<ConformMap>(`/api/folders/${w.root}/conform`);
		expect(map.folder).toEqual({ id: w.root, name: "Footage" });
		expect(map.data.map((c) => c.title)).toEqual(["C0040", "C0041"]);
		const c40 = map.data[0];
		expect(c40).toMatchObject({
			videoId: w.c40,
			folderPath: "Day 1",
			reel: "C0040",
			clipName: "C0040",
			startTimecode: "00:18:40:00",
			endTimecode: "00:22:13:00",
			timecodeRate: 24,
			dropFrame: false,
			frameRate: 23.976,
			durationFrames: 5112,
			width: 3840,
			height: 2160,
			codec: "AVC_3840_2160_H422IP@L51",
			camera: "ILME-FX3A",
		});
		expect(c40?.original).toMatchObject({ filename: "C0040.MP4", status: "ready", url: null });
		expect(c40?.proxy).toMatchObject({ status: "ready", source: "file", filename: "C0040.mov" });
		expect(c40?.proxy.url).toContain("/proxy/C0040_proxy.mov");
		expect(decodeURIComponent(c40?.proxy.url ?? "")).toContain('filename="C0040.mov"');
		// No proxy file, review encode ready: missing until someone asks for a rendition.
		expect(map.data[1]?.proxy.status).toBe("missing");
		expect(map.data[1]).toMatchObject({ clipName: "A001C041", reel: "A001C041", startTimecode: null });
		expect(map.summary).toMatchObject({ clips: 2, proxiesReady: 1, proxiesMissing: 1 });
		expect(map.nextCursor).toBeNull();
	});

	it("signs originals only when asked, filters kind and recursion, and pages", async () => {
		const w = await seeded();
		stubMux({});
		const withOriginals = await api().json<ConformMap>(`/api/folders/${w.root}/conform?originals=true`);
		expect(withOriginals.data[0]?.original.url).toContain("/source/C0040.MP4");
		const cuts = await api().json<ConformMap>(`/api/folders/${w.root}/conform?kind=cut`);
		expect(cuts.data.map((c) => c.videoId)).toEqual([w.cut]);
		const shallow = await api().json<ConformMap>(`/api/folders/${w.root}/conform?recursive=false&kind=all`);
		expect(shallow.data.map((c) => c.videoId)).toEqual([w.cut]);
		const first = await api().json<ConformMap>(`/api/folders/${w.root}/conform?limit=1`);
		expect(first.data).toHaveLength(1);
		expect(first.nextCursor).not.toBeNull();
		const second = await api().json<ConformMap>(
			`/api/folders/${w.root}/conform?limit=1&cursor=${first.nextCursor}`,
		);
		expect(second.data.map((c) => c.title)).toEqual(["C0041"]);
		expect(second.nextCursor).toBeNull();
	});

	it("exports CSV and ALE files", async () => {
		const w = await seeded();
		stubMux({});
		const csv = await api().call(`/api/folders/${w.root}/conform?format=csv`);
		expect(csv.headers.get("content-type")).toContain("text/csv");
		const text = await csv.text();
		expect(text.split("\r\n")[0]).toContain('"video_id","title"');
		expect(text).toContain('"00:18:40:00"');
		const ale = await api().call(`/api/folders/${w.root}/conform?format=ale&limit=1`);
		expect(ale.headers.get("content-disposition")).toContain("Footage_conform.ale");
		expect(ale.headers.get("kinema-next-cursor")).toBeTruthy();
		const body = await ale.text();
		expect(body.startsWith("Heading\nFIELD_DELIM\tTABS\n")).toBe(true);
		expect(body).toContain("\nData\nC0040\tVA1A2\t00:18:40:00\t00:22:13:00\tC0040\tC0040.MP4\t");
		// An ALE carries no URLs, so nothing was signed.
		expect(body).not.toContain("X-Amz");
	});

	it("404s a missing folder", async () => {
		await setup();
		expect((await api().call("/api/folders/nope/conform")).status).toBe(404);
	});
});

describe("POST /conform", () => {
	it("maps a selection in the given order and 404s unknown ids", async () => {
		const w = await seeded();
		stubMux({});
		const map = await api().json<ConformMap>("/api/conform", {
			method: "POST",
			body: { videoIds: [w.c41, w.c40] },
		});
		expect(map.folder).toBeNull();
		expect(map.data.map((c) => c.videoId)).toEqual([w.c41, w.c40]);
		expect(map.data[1]?.folderPath).toBe("Footage/Day 1");
		const res = await api().call("/api/conform", { method: "POST", body: { videoIds: [w.c40, "v_nope"] } });
		expect(res.status).toBe(404);
	});
});

describe("Mux renditions as proxies", () => {
	it("asks Mux once per clip, then serves the ready MP4 by its signed URL", async () => {
		const w = await seeded();
		const mux = stubMux({ "asset-41": [] });
		const result = await api().json<{
			requested: number;
			remaining: number;
			data: { videoId: string; proxy: { status: string } }[];
		}>("/api/conform/proxies", { method: "POST", body: { folderId: w.root } });
		// c40 has a proxy file; the cut isn't raw; only c41 needs one.
		expect(result.requested).toBe(1);
		expect(mux.posts).toEqual([{ assetId: "asset-41", body: { resolution: "720p" } }]);
		expect(result.data.find((d) => d.videoId === w.c41)?.proxy.status).toBe("preparing");
		expect(result.remaining).toBe(0);

		// A second call costs nothing: the rendition is already on its way.
		const again = await api().json<{ requested: number }>("/api/conform/proxies", {
			method: "POST",
			body: { videoIds: [w.c41] },
		});
		expect(again.requested).toBe(0);
		expect(mux.posts).toHaveLength(1);

		// Mux finishes; the next map read polls (once the interval has passed).
		mux.files["asset-41"] = [
			{ name: "720p.mp4", ext: "mp4", status: "ready", filesize: "4096", width: 1280, height: 720 },
		];
		await getDb(env)
			.update(proxyRenditions)
			.set({ lastPolledAt: 0 })
			.where(eq(proxyRenditions.videoId, w.c41))
			.run();
		const map = await api().json<ConformMap>(`/api/folders/${w.root}/conform`);
		const c41 = map.data.find((c) => c.videoId === w.c41);
		expect(c41?.proxy).toMatchObject({
			status: "ready",
			source: "rendition",
			filename: "A001C041.mp4",
			sizeBytes: 4096,
		});
		expect(c41?.proxy.url).toMatch(/^https:\/\/stream\.mux\.com\/pb-41\/720p\.mp4\?token=/);
	});

	it("reports a skipped rendition as unavailable and drops renditions of a replaced asset", async () => {
		const w = await seeded();
		const mux = stubMux({ "asset-41": [{ name: "720p.mp4", ext: "mp4", status: "skipped" }] });
		const result = await api().json<{
			requested: number;
			data: { videoId: string; proxy: { status: string; detail: string | null } }[];
		}>("/api/conform/proxies", { method: "POST", body: { videoIds: [w.c41] } });
		expect(result.requested).toBe(0);
		expect(mux.posts).toHaveLength(0);
		expect(result.data[0]?.proxy).toMatchObject({ status: "unavailable" });
		expect(result.data[0]?.proxy.detail).toContain("smaller than 720p");
		// A reprocess swaps the asset: the old rendition no longer counts.
		await getDb(env).update(videos).set({ muxAssetId: "asset-41b" }).where(eq(videos.id, w.c41)).run();
		const map = await api().json<ConformMap>(`/api/folders/${w.day2}/conform`);
		expect(map.data[0]?.proxy.status).toBe("missing");
	});
});

describe("scopes and key constraints", () => {
	it("needs media:download to read and media:process to prepare", async () => {
		const w = await seeded();
		stubMux({ "asset-41": [] });
		const reader = await seedKey(ADMIN, ["media:download"]);
		expect((await api().call(`/api/folders/${w.root}/conform`, withKey(reader))).status).toBe(200);
		const prepare = await api().call(
			"/api/conform/proxies",
			withKey(reader, { method: "POST", body: { folderId: w.root } }),
		);
		expect(prepare.status).toBe(403);
		const noDownload = await seedKey(ADMIN, ["videos:read", "media:read"]);
		expect((await api().call(`/api/folders/${w.root}/conform`, withKey(noDownload))).status).toBe(403);
	});

	it("never leaks videos outside a folder-limited key", async () => {
		const w = await seeded();
		stubMux({});
		const key = await seedKey(ADMIN, ["media:download", "media:process"], { folderIds: [w.day1] });
		// Its own folder: only what's under it.
		const map = await api().json<ConformMap>(`/api/folders/${w.day1}/conform`, withKey(key));
		expect(map.data.map((c) => c.videoId)).toEqual([w.c40]);
		// Selection paths start at the key's top folder.
		const picked = await api().json<ConformMap>(
			"/api/conform",
			withKey(key, { method: "POST", body: { videoIds: [w.c40] } }),
		);
		expect(picked.data[0]?.folderPath).toBe("Day 1");
		// The parent folder and other folders look missing.
		expect((await api().call(`/api/folders/${w.root}/conform`, withKey(key))).status).toBe(404);
		expect((await api().call(`/api/folders/${w.other}/conform`, withKey(key))).status).toBe(404);
		// Naming a hidden video is refused, not answered.
		const hidden = await api().call(
			"/api/conform",
			withKey(key, { method: "POST", body: { videoIds: [w.c40, w.hidden] } }),
		);
		expect(hidden.status).toBe(403);
		const prepare = await api().call(
			"/api/conform/proxies",
			withKey(key, { method: "POST", body: { folderId: w.root } }),
		);
		expect(prepare.status).toBe(403);
	});
});

describe("ALE writer", () => {
	it("formats rates and video formats as Avid expects", () => {
		expect(aleFps(24000 / 1001)).toBe("23.976");
		expect(aleFps(30000 / 1001)).toBe("29.97");
		expect(aleFps(25)).toBe("25");
		expect(aleVideoFormat(1080)).toBe("1080");
		expect(aleVideoFormat(2160)).toBe("CUSTOM");
		expect(conformAle([])).toContain("FPS\t24\n");
	});

	it("reads Mux rendition states", () => {
		expect(renditionStateOf([], "720p")).toEqual({ status: "absent" });
		expect(renditionStateOf([{ name: "720p.mp4", ext: "mp4", status: "preparing" }], "720p")).toEqual({
			status: "preparing",
			name: "720p.mp4",
		});
		expect(renditionStateOf([{ name: "highest.mp4", ext: "mp4", status: "ready" }], "720p")).toEqual({
			status: "absent",
		});
	});
});
