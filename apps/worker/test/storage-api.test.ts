// The storage routes through the full app (auth, key enforcement and the
// registry's response check): the usage and cost dashboard, storage classes
// and jobs, the lifecycle policy (dry run, applied through a mocked
// Cloudflare API), clips (review via a mocked Mux, original with an MP4
// byte-range hint from a synthetic file), timeline export and import, and
// what folder-limited keys can't see. Nothing here talks to real R2 or Mux.
import { env } from "cloudflare:test";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Scope } from "#shared/api.ts";
import type { Video, VideoFile } from "#shared/contract.ts";
import {
	type Clip,
	type ClipDeleteResult,
	DEFAULT_STORAGE_POLICY,
	type StorageJob,
	type StorageReport,
} from "#shared/schemas/storage.ts";
import { GB, r2MonthlyCost, r2StandardRate, STORAGE_RATES } from "#shared/storage-rates.ts";
import { getDb } from "../db/client.ts";
import { clips, storageJobs, storagePolicies } from "../db/schema/storage.ts";
import { comments, events, videoFiles, videoLinks, videos } from "../db/schema.ts";
import { sweepClips } from "../media/clips.ts";
import { mp4RangeHint, rangeFromMoov } from "../media/mp4-index.ts";
import { ADMIN, MEMBER, resetTables, seedFolder, seedVideo, setup, userId, VIEWER } from "./api-helpers.ts";
import { mediaApi, seedKey, withKey } from "./media-fixtures.ts";

const db = () => getDb(env);

class FakeQueue {
	sent: unknown[] = [];
	async send(body: unknown) {
		this.sent.push(body);
	}
}

let queue: FakeQueue;
let api: ReturnType<typeof mediaApi>;

afterEach(() => vi.unstubAllGlobals());
beforeEach(async () => {
	await resetTables();
	await db().delete(storageJobs);
	await db().delete(clips);
	await db().delete(storagePolicies);
	queue = new FakeQueue();
	api = mediaApi({ WEBHOOK_QUEUE: queue as unknown as Queue });
});

async function readyFile(
	videoId: string,
	role: "source" | "proxy",
	values: Partial<typeof videoFiles.$inferInsert> = {},
) {
	await db()
		.update(videoFiles)
		.set({ status: "ready", key: `raw/${videoId}/${role}/f.mp4`, filename: "f.mp4", sizeBytes: 0, ...values })
		.where(and(eq(videoFiles.videoId, videoId), eq(videoFiles.role, role)));
}

// ---------------------------------------------------------------------------

describe("cost maths", () => {
	it("prices bytes per class, with the R2 price change", () => {
		expect(r2MonthlyCost(100 * GB, 0, 0.015)).toBe(1.5);
		expect(r2MonthlyCost(100 * GB, 50 * GB, 0.015)).toBe(2);
		expect(r2MonthlyCost(1, 1, 0.015)).toBe(0);
		expect(r2StandardRate(Date.UTC(2027, 2, 14, 23))).toBe(0.015);
		expect(r2StandardRate(Date.UTC(2027, 2, 15))).toBe(0.0185);
		expect(STORAGE_RATES.r2.infrequentAccessPerGbMonth).toBe(0.01);
	});
});

describe("GET /storage", () => {
	it("sums by class, kind and role, and down the folder tree", async () => {
		const { team } = await setup();
		const shoot = await seedFolder(team.id, "Shoot");
		const day1 = await seedFolder(team.id, "Day 1", shoot);
		const edit = await seedFolder(team.id, "Edit");
		const raw = await seedVideo(day1, { kind: "raw", durationSeconds: 600, muxAssetId: "a1" });
		await readyFile(raw, "source", { sizeBytes: 300 * GB, storageClass: "InfrequentAccess" });
		await readyFile(raw, "proxy", { sizeBytes: 20 * GB });
		const cut = await seedVideo(edit, { kind: "cut", durationSeconds: 120, muxAssetId: "a2" });
		await db().update(videos).set({ resolutionTier: "2160p" }).where(eq(videos.id, cut));
		await readyFile(cut, "source", { sizeBytes: 80 * GB });
		// Not counted: an upload in progress.
		const pending = await seedVideo(edit, { kind: "cut" });
		await db()
			.update(videoFiles)
			.set({ status: "uploading", sizeBytes: 999 * GB })
			.where(eq(videoFiles.videoId, pending));

		const { storage } = await api.json<{ storage: StorageReport }>("/api/storage");
		expect(storage.totals).toEqual({ bytes: 400 * GB, files: 3 });
		const rate = r2StandardRate(Date.now());
		expect(storage.byClass).toEqual([
			{ storageClass: "Standard", bytes: 100 * GB, files: 2, monthlyCost: r2MonthlyCost(100 * GB, 0, rate) },
			{ storageClass: "InfrequentAccess", bytes: 300 * GB, files: 1, monthlyCost: 3 },
		]);
		expect(storage.byKind).toEqual([
			{ kind: "cut", bytes: 80 * GB, files: 1 },
			{ kind: "raw", bytes: 320 * GB, files: 2 },
		]);
		expect(storage.byRole).toEqual([
			{ role: "source", bytes: 380 * GB, files: 2 },
			{ role: "proxy", bytes: 20 * GB, files: 1 },
		]);
		expect(storage.folders.map((f) => [f.folder.name, f.bytes, f.infrequentAccessBytes])).toEqual([
			["Shoot", 320 * GB, 300 * GB],
			["Edit", 80 * GB, 0],
		]);
		expect(storage.cost).toMatchObject({
			r2Monthly: r2MonthlyCost(100 * GB, 300 * GB, rate),
			r2MonthlyAfterPriceChange: 1.85 + 3,
			r2MonthlyIfAllStandard: r2MonthlyCost(400 * GB, 0, rate),
			muxMonthly: Math.round((10 * 0.003 + 2 * 0.0096) * 100) / 100,
		});
		expect(storage.mux).toEqual({ assets: 2, minutes: { "1080p": 10, "2160p": 2 } });

		// The subtree report: Day 1 under Shoot.
		const sub = await api.json<{ storage: StorageReport }>(`/api/folders/${shoot}/storage`);
		expect(sub.storage.totals.bytes).toBe(320 * GB);
		expect(sub.storage.scope.folder).toMatchObject({ id: shoot, name: "Shoot" });
		expect(sub.storage.folders.map((f) => f.folder.name)).toEqual(["Day 1"]);
	});

	it("a folder-limited key sees only its folders", async () => {
		const { team } = await setup();
		const mine = await seedFolder(team.id, "Mine");
		const other = await seedFolder(team.id, "Other");
		const a = await seedVideo(mine, { kind: "raw" });
		await readyFile(a, "source", { sizeBytes: 5 * GB });
		const b = await seedVideo(other, { kind: "raw" });
		await readyFile(b, "source", { sizeBytes: 7 * GB });
		const token = await seedKey(ADMIN, ["folders:read", "storage:manage"], { folderIds: [mine] });

		const { storage } = await api.json<{ storage: StorageReport }>("/api/storage", withKey(token));
		expect(storage.totals.bytes).toBe(5 * GB);
		expect(storage.folders.map((f) => f.folder.name)).toEqual(["Mine"]);
		expect((await api.call(`/api/folders/${other}/storage`, withKey(token))).status).toBe(404);
		// The policy is bucket-wide: refused to constrained keys.
		expect((await api.call("/api/storage/policy", withKey(token))).status).toBe(403);
	});
});

// ---------------------------------------------------------------------------

describe("storage classes", () => {
	/** Answers R2 S3 calls (aws4fetch goes through global fetch). */
	function stubS3() {
		const calls: { method: string; url: string; headers: Headers }[] = [];
		vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			calls.push({ method: request.method, url: request.url, headers: request.headers });
			return new Response('<CopyObjectResult><ETag>"x"</ETag></CopyObjectResult>');
		});
		return calls;
	}

	it("admins move small files inline; members can't", async () => {
		const { team } = await setup();
		const folder = await seedFolder(team.id, "Shoot");
		const id = await seedVideo(folder, { kind: "raw" });
		await readyFile(id, "source", { sizeBytes: 1000 });
		const calls = stubS3();

		const denied = await api.call(`/api/videos/${id}/files/source`, {
			method: "PATCH",
			as: MEMBER,
			body: { storageClass: "InfrequentAccess" },
		});
		expect(denied.status).toBe(403);

		const { file, job } = await api.json<{ file: VideoFile; job: StorageJob | null }>(
			`/api/videos/${id}/files/source`,
			{ method: "PATCH", body: { storageClass: "InfrequentAccess" } },
		);
		expect(job).toBeNull();
		expect(file.storageClass).toBe("InfrequentAccess");
		expect(calls).toHaveLength(1);
		expect(calls[0]?.headers.get("x-amz-storage-class")).toBe("STANDARD_IA");
		const types = (await db().select().from(events)).map((e) => e.type);
		expect(types).toContain("file.storage_class.changed");
	});

	it("large files and verification run as queued jobs", async () => {
		const { team } = await setup();
		const folder = await seedFolder(team.id, "Shoot");
		const id = await seedVideo(folder, { kind: "raw" });
		await readyFile(id, "source", { sizeBytes: 90 * GB });

		const { job } = await api.json<{ file: VideoFile; job: StorageJob }>(`/api/videos/${id}/files/source`, {
			method: "PATCH",
			body: { storageClass: "InfrequentAccess" },
		});
		expect(job).toMatchObject({ kind: "storage_class", status: "queued", bytesTotal: 90 * GB, progress: 0 });
		expect(queue.sent).toEqual([{ kind: "storage", jobId: job.id }]);
		// One move at a time.
		const again = await api.call(`/api/videos/${id}/files/source`, {
			method: "PATCH",
			body: { storageClass: "InfrequentAccess" },
		});
		expect(again.status).toBe(409);

		const verify = await api.json<{ job: StorageJob }>(
			`/api/videos/${id}/files/source/verify`,
			{ method: "POST" },
			202,
		);
		expect(verify.job).toMatchObject({ kind: "verify", status: "queued", result: null });
		const fetched = await api.json<{ job: StorageJob }>(`/api/storage/jobs/${verify.job.id}`);
		expect(fetched.job.id).toBe(verify.job.id);

		// Missing file: not ready.
		expect((await api.call(`/api/videos/${id}/files/proxy/verify`, { method: "POST" })).status).toBe(409);
	});

	it("keys outside the folder get 404 for the video's jobs", async () => {
		const { team } = await setup();
		const a = await seedFolder(team.id, "A");
		const b = await seedFolder(team.id, "B");
		const id = await seedVideo(b, { kind: "raw" });
		await readyFile(id, "source", { sizeBytes: 10 });
		const { job } = await api.json<{ job: StorageJob }>(
			`/api/videos/${id}/files/source/verify`,
			{ method: "POST" },
			202,
		);
		const token = await seedKey(ADMIN, ["videos:read", "storage:manage"], { folderIds: [a] });
		expect((await api.call(`/api/storage/jobs/${job.id}`, withKey(token))).status).toBe(404);
		expect(
			(await api.call(`/api/videos/${id}/files/source/verify`, withKey(token, { method: "POST" }))).status,
		).toBe(404);
	});
});

// ---------------------------------------------------------------------------

describe("lifecycle policy", () => {
	type PolicyResult = {
		lifecycle: { rules: { id: string }[]; applied: boolean; commands: string[]; note: string };
		appliedAt: number | null;
	};

	it("dry run and save without an API token print the rules and commands", async () => {
		await setup();
		const dry = await api.json<PolicyResult>("/api/storage/policy?dryRun=true", {
			method: "PUT",
			body: DEFAULT_STORAGE_POLICY,
		});
		expect(dry.lifecycle.applied).toBe(false);
		expect(dry.lifecycle.rules.map((r) => r.id)).toEqual([
			"Default Multipart Abort Rule",
			"kinema-raw-to-ia",
			"kinema-cuts-to-ia",
		]);
		expect(dry.lifecycle.note).toMatch(/Dry run/);
		expect(await db().select().from(storagePolicies)).toEqual([]);

		const saved = await api.json<PolicyResult>("/api/storage/policy", {
			method: "PUT",
			body: DEFAULT_STORAGE_POLICY,
		});
		expect(saved.lifecycle.applied).toBe(false);
		expect(saved.lifecycle.commands).toContain(
			"wrangler r2 bucket lifecycle add kinema-test kinema-raw-to-ia raw/ --ia-transition-days 30 --force",
		);
		const read = await api.json<{ policy: typeof DEFAULT_STORAGE_POLICY }>("/api/storage/policy");
		expect(read.policy).toEqual(DEFAULT_STORAGE_POLICY);

		expect((await api.call("/api/storage/policy", { as: MEMBER })).status).toBe(403);
		const dup = await api.call("/api/storage/policy", {
			method: "PUT",
			body: { rules: [DEFAULT_STORAGE_POLICY.rules[0], { ...DEFAULT_STORAGE_POLICY.rules[0], id: "x" }] },
		});
		expect(dup.status).toBe(400);
	});

	it("with a token, reads the bucket's rules and writes the whole set back", async () => {
		await setup();
		const existing = [
			{
				id: "Default Multipart Abort Rule",
				enabled: true,
				conditions: {},
				abortMultipartUploadsTransition: { condition: { type: "Age", maxAge: 604800 } },
			},
		];
		const puts: unknown[] = [];
		vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			expect(request.url).toBe(
				"https://api.cloudflare.com/client/v4/accounts/acct/r2/buckets/kinema-test/lifecycle",
			);
			expect(request.headers.get("authorization")).toBe("Bearer cf-token");
			if (request.method === "PUT") puts.push(await request.json());
			return Response.json({ success: true, result: { rules: existing }, errors: [] });
		});
		const vars = { R2_LIFECYCLE_API_TOKEN: "cf-token", CLOUDFLARE_ACCOUNT_ID: "acct" } as Partial<Env>;
		const tokenApi = mediaApi(vars);
		const result = await tokenApi.json<PolicyResult>("/api/storage/policy", {
			method: "PUT",
			body: DEFAULT_STORAGE_POLICY,
		});
		expect(result.lifecycle.applied).toBe(true);
		expect(result.appliedAt).toEqual(expect.any(Number));
		expect(puts).toHaveLength(1);
		expect((puts[0] as { rules: { id: string }[] }).rules.map((r) => r.id)).toEqual([
			"Default Multipart Abort Rule",
			"kinema-raw-to-ia",
			"kinema-cuts-to-ia",
		]);
	});
});

// ---------------------------------------------------------------------------
// A synthetic MP4: ftyp, mdat, then moov (like a camera). Video: 10 samples
// of 100 bytes at 10 fps; audio: 10 chunks of 10 x 4-byte samples at 100 Hz,
// interleaved one video sample + one audio chunk at a time.

const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
const box = (type: string, ...payload: number[][]) => {
	const body = payload.flat();
	return [...u32(8 + body.length), ...ascii(type), ...body];
};
const full = (type: string, ...payload: number[][]) => box(type, [0, 0, 0, 0], ...payload);

function track(
	handler: string,
	timescale: number,
	count: number,
	delta: number,
	sizes: number[] | number,
	offsets: number[],
	perChunk: number,
	stss?: number[],
) {
	const stsz = Array.isArray(sizes)
		? [...u32(0), ...u32(sizes.length), ...sizes.flatMap(u32)]
		: [...u32(sizes), ...u32(count)];
	return box(
		"trak",
		box(
			"mdia",
			full("mdhd", u32(0), u32(0), u32(timescale), u32(count * delta), u32(0)),
			full("hdlr", u32(0), ascii(handler), u32(0), u32(0), u32(0), [0]),
			box(
				"minf",
				box(
					"stbl",
					full("stsd", u32(0)),
					full("stts", u32(1), u32(count), u32(delta)),
					...(stss ? [full("stss", u32(stss.length), stss.flatMap(u32))] : []),
					full("stsc", u32(1), u32(1), u32(perChunk), u32(1)),
					full("stsz", stsz),
					full("stco", u32(offsets.length), offsets.flatMap(u32)),
				),
			),
		),
	);
}

function syntheticMp4(stss?: number[]) {
	const ftyp = box("ftyp", ascii("isom"), u32(0));
	const dataStart = ftyp.length + 8;
	const mdat = box("mdat", new Array(10 * 140).fill(1));
	const video = Array.from({ length: 10 }, (_, i) => dataStart + i * 140);
	const audio = video.map((o) => o + 100);
	const moov = box(
		"moov",
		full("mvhd", new Array(96).fill(0)),
		track("vide", 10, 10, 1, new Array(10).fill(100), video, 1, stss),
		track("soun", 100, 100, 1, 4, audio, 10),
	);
	return { bytes: new Uint8Array([...ftyp, ...mdat, ...moov]), dataStart, moov: new Uint8Array(moov) };
}

describe("MP4 byte ranges", () => {
	it("maps a time range to the bytes of every track's samples", async () => {
		const { bytes, dataStart, moov } = syntheticMp4();
		// 0.3-0.5 s: video samples 3-4 and audio chunks 3-4.
		expect(rangeFromMoov(moov, 0.3, 0.5)).toEqual({
			byteRange: { start: dataStart + 3 * 140, end: dataStart + 5 * 140 - 1 },
			allIntra: true,
			tracks: 2,
		});
		const reads: [number, number][] = [];
		const hint = await mp4RangeHint(
			async (offset, length) => {
				reads.push([offset, length]);
				return bytes.slice(offset, offset + length);
			},
			bytes.length,
			0.3,
			0.5,
		);
		expect(hint.byteRange).toEqual({ start: dataStart + 3 * 140, end: dataStart + 5 * 140 - 1 });
		expect(hint.moovBytes).toBe(moov.length);
		// Box headers plus moov, never mdat.
		expect(reads.reduce((n, [, l]) => n + l, 0)).toBeLessThan(moov.length + 64);
	});

	it("long-GOP video starts at the keyframe before the range", () => {
		const { dataStart, moov } = syntheticMp4([1, 6]);
		expect(rangeFromMoov(moov, 0.3, 0.5)).toMatchObject({
			byteRange: { start: dataStart, end: dataStart + 5 * 140 - 1 },
			allIntra: false,
		});
		expect(rangeFromMoov(moov, 0.7, 0.8).byteRange?.start).toBe(dataStart + 5 * 140);
	});
});

// ---------------------------------------------------------------------------

async function muxSigningVars(): Promise<Partial<Env>> {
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
	return {
		MUX_PRIVATE_KEY: `-----BEGIN PRIVATE KEY-----\n${btoa(binary)}\n-----END PRIVATE KEY-----\n`,
		MUX_SIGNING_KEY: "kid-clips",
	};
}

/** Mux's asset API for one clip asset whose state the test moves along. */
function stubMux() {
	const state = {
		created: [] as Record<string, unknown>[],
		status: "preparing" as "preparing" | "ready" | "errored",
		rendition: null as null | { name: string; ext: string; status: string; filesize?: string },
		addedRendition: 0,
		deleted: [] as string[],
	};
	vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		expect(url.host).toBe("api.mux.com");
		if (request.method === "POST" && url.pathname === "/video/v1/assets") {
			state.created.push((await request.json()) as Record<string, unknown>);
			return Response.json(
				{
					data: {
						id: "clip-asset",
						status: "preparing",
						playback_ids: [{ id: "clip-pb", policy: "signed" }],
					},
				},
				{ status: 201 },
			);
		}
		if (request.method === "POST" && url.pathname.endsWith("/static-renditions")) {
			state.addedRendition++;
			return Response.json({ data: {} }, { status: 201 });
		}
		if (request.method === "DELETE") {
			state.deleted.push(url.pathname);
			return new Response(null, { status: 204 });
		}
		return Response.json({
			data: {
				id: "clip-asset",
				status: state.status,
				playback_ids: [{ id: "clip-pb", policy: "signed" }],
				static_renditions: { files: state.rendition ? [state.rendition] : [] },
				errors: state.status === "errored" ? { messages: ["Input too short"] } : undefined,
			},
		});
	});
	return state;
}

describe("clips", () => {
	async function playable() {
		const { team } = await setup();
		const folder = await seedFolder(team.id, "Edit");
		const id = await seedVideo(folder, {
			kind: "cut",
			title: "Launch film",
			durationSeconds: 90,
			muxAssetId: "src-asset",
			muxPlaybackId: "src-pb",
		});
		return { folder, id, team };
	}

	it("review: a Mux clip asset until its MP4 is ready, then a signed URL", async () => {
		const { id } = await playable();
		const vars = await muxSigningVars();
		const clipApi = mediaApi(vars);
		const mux = stubMux();

		const { clip } = await clipApi.json<{ clip: Clip }>(
			`/api/videos/${id}/clips`,
			{ method: "POST", as: MEMBER, body: { start: 12, end: 27.5 } },
			201,
		);
		expect(clip).toMatchObject({ source: "review", status: "preparing", url: null, start: 12, end: 27.5 });
		expect(mux.created[0]).toMatchObject({
			inputs: [{ url: "mux://assets/src-asset", start_time: 12, end_time: 27.5 }],
			playback_policies: ["signed"],
			static_renditions: [{ resolution: "highest" }],
			passthrough: `kinema-clip:${clip.id}`,
		});

		// Ready without a rendition: one is requested.
		mux.status = "ready";
		await db().update(clips).set({ lastPolledAt: 0 }).where(eq(clips.id, clip.id));
		expect((await clipApi.json<{ clip: Clip }>(`/api/clips/${clip.id}`)).clip.status).toBe("preparing");
		expect(mux.addedRendition).toBe(1);

		mux.rendition = { name: "highest.mp4", ext: "mp4", status: "ready", filesize: "123456" };
		await db().update(clips).set({ lastPolledAt: 0 }).where(eq(clips.id, clip.id));
		const ready = await clipApi.json<{ clip: Clip }>(`/api/clips/${clip.id}`);
		expect(ready.clip).toMatchObject({ status: "ready", sizeBytes: 123456 });
		expect(ready.clip.url).toMatch(/^https:\/\/stream\.mux\.com\/clip-pb\/highest\.mp4\?token=ey/);
		const [header, payload] = (ready.clip.url ?? "").split("token=")[1]?.split(".") ?? [];
		expect(JSON.parse(atob(header ?? ""))).toMatchObject({ alg: "RS256", kid: "kid-clips" });
		expect(JSON.parse(atob((payload ?? "").replace(/-/g, "+").replace(/_/g, "/")))).toMatchObject({
			sub: "clip-pb",
			aud: "v",
		});
		const readyEvents = (await db().select().from(events)).filter((e) => e.type === "clip.ready");
		expect(readyEvents).toHaveLength(1);
		expect(JSON.stringify(readyEvents[0]?.data)).not.toContain("token=");

		// Expiry deletes the Mux asset.
		await db()
			.update(clips)
			.set({ readyAt: Date.now() - 8 * 86_400_000 })
			.where(eq(clips.id, clip.id));
		expect(await sweepClips(makeVars(vars), db())).toEqual({ ready: 0, expired: 1 });
		expect(mux.deleted).toEqual(["/video/v1/assets/clip-asset"]);
		expect((await clipApi.json<{ clip: Clip }>(`/api/clips/${clip.id}`)).clip).toMatchObject({
			status: "expired",
			url: null,
		});
	});

	it("review: a Mux failure fails the clip; bad ranges and unplayable videos are refused", async () => {
		const { id, folder } = await playable();
		const mux = stubMux();
		const { clip } = await api.json<{ clip: Clip }>(
			`/api/videos/${id}/clips`,
			{ method: "POST", body: { start: 0, end: 1 } },
			201,
		);
		mux.status = "errored";
		const swept = await sweepClips(makeVars({}), db());
		expect(swept.ready).toBe(0);
		expect((await api.json<{ clip: Clip }>(`/api/clips/${clip.id}`)).clip).toMatchObject({
			status: "failed",
			error: "Mux: Input too short",
		});

		expect(
			(await api.call(`/api/videos/${id}/clips`, { method: "POST", body: { start: 5, end: 5.2 } })).status,
		).toBe(400);
		expect(
			(await api.call(`/api/videos/${id}/clips`, { method: "POST", body: { start: 80, end: 95 } })).status,
		).toBe(400);
		const unplayable = await seedVideo(folder, { kind: "cut", status: "processing" });
		expect(
			(await api.call(`/api/videos/${unplayable}/clips`, { method: "POST", body: { start: 0, end: 2 } }))
				.status,
		).toBe(409);
	});

	it("original: a signed URL, the byte range, the camera timecode and an ffmpeg command", async () => {
		const { team } = await setup();
		const folder = await seedFolder(team.id, "Shoot");
		const id = await seedVideo(folder, { kind: "raw", durationSeconds: 1, frameRate: 10 });
		const { bytes, dataStart } = syntheticMp4();
		const key = `raw/${id}/source/C0013.MP4`;
		await env.BUCKET.put(key, bytes);
		await readyFile(id, "source", {
			key,
			filename: "C0013.MP4",
			sizeBytes: bytes.length,
			camera: { startTimecode: "01:00:00:00", timecodeRate: 10, frameRate: 10 },
		});
		const { clip } = await api.json<{ clip: Clip }>(
			`/api/videos/${id}/clips`,
			{ method: "POST", as: MEMBER, body: { start: 0.2, end: 0.7, source: "original" } },
			201,
		);
		expect(clip).toMatchObject({
			source: "original",
			status: "ready",
			filename: "C0013_0.2-0.7.mp4",
			sizeBytes: 700,
			sourceTimecode: { start: "01:00:00:02", end: "01:00:00:07" },
			original: { byteRange: { start: dataStart + 280, end: dataStart + 979 }, allIntra: true },
		});
		expect(clip.url).toContain(`/kinema-test/${key}?`);
		expect(clip.url).toContain("X-Amz-Signature=");
		expect(clip.original?.ffmpeg).toBe(
			`ffmpeg -ss 0.2 -to 0.7 -i '${clip.url}' -map 0:v -map '0:a?' -c copy 'C0013_0.2-0.7.mp4'`,
		);
		const types = (await db().select().from(events)).map((e) => e.type);
		expect(types).toEqual(["clip.ready"]);

		// A key outside the folder can't see it; one without media:export can't make one.
		const other = await seedFolder(team.id, "Other");
		const outside = await seedKey(ADMIN, ["media:export"], { folderIds: [other] });
		expect((await api.call(`/api/clips/${clip.id}`, withKey(outside))).status).toBe(404);
		const noScope = await seedKey(ADMIN, ["videos:read"] as Scope[]);
		const refused = await api.call(
			`/api/videos/${id}/clips`,
			withKey(noScope, { method: "POST", body: { start: 0, end: 1, source: "original" } }),
		);
		expect(refused.status).toBe(403);
	});

	it("DELETE /clips/:id: dry run, Mux asset gone for review clips, the original untouched", async () => {
		const { id, team } = await playable();
		const mux = stubMux();
		const { clip } = await api.json<{ clip: Clip }>(
			`/api/videos/${id}/clips`,
			{ method: "POST", as: MEMBER, body: { start: 12, end: 27.5 } },
			201,
		);

		const dry = await api.json<ClipDeleteResult>(`/api/clips/${clip.id}?dryRun=true`, { method: "DELETE" });
		expect(dry).toMatchObject({ id: clip.id, dryRun: true, deleted: false, removes: { muxAsset: true } });
		expect(mux.deleted).toEqual([]);
		expect(await db().select().from(clips).where(eq(clips.id, clip.id))).toHaveLength(1);

		const viewer = await api.call(`/api/clips/${clip.id}`, { method: "DELETE", as: VIEWER });
		expect(viewer.status).toBe(403);
		const other = await seedFolder(team.id, "Other");
		const outside = await seedKey(ADMIN, ["media:export"], { folderIds: [other] });
		expect((await api.call(`/api/clips/${clip.id}`, withKey(outside, { method: "DELETE" }))).status).toBe(
			404,
		);

		const done = await api.json<ClipDeleteResult>(`/api/clips/${clip.id}`, { method: "DELETE", as: MEMBER });
		expect(done).toMatchObject({ dryRun: false, deleted: true, removes: { muxAsset: true } });
		expect(done.clip).toMatchObject({ id: clip.id, status: "preparing", url: null });
		expect(mux.deleted).toEqual(["/video/v1/assets/clip-asset"]);
		expect((await api.call(`/api/clips/${clip.id}`)).status).toBe(404);
		expect((await api.call(`/api/clips/${clip.id}`, { method: "DELETE" })).status).toBe(404);
		const deletedEvents = (await db().select().from(events)).filter((e) => e.type === "clip.deleted");
		expect(deletedEvents).toHaveLength(1);
		expect(deletedEvents[0]).toMatchObject({ videoId: id });

		// An original clip owns no media: the original stays in storage.
		const key = `raw/${id}/source/C0099.MP4`;
		await env.BUCKET.put(key, new Uint8Array([1, 2, 3]));
		await readyFile(id, "source", { key, filename: "C0099.MP4", sizeBytes: 3 });
		const now = Date.now();
		await db().insert(clips).values({
			id: "clp_orig",
			videoId: id,
			source: "original",
			startSeconds: 0,
			endSeconds: 1,
			status: "ready",
			key,
			filename: "C0099_0-1.mp4",
			createdAt: now,
			updatedAt: now,
			readyAt: now,
		});
		const original = await api.json<ClipDeleteResult>("/api/clips/clp_orig", { method: "DELETE" });
		expect(original).toMatchObject({ deleted: true, removes: { muxAsset: false }, clip: { url: null } });
		expect(mux.deleted).toHaveLength(1);
		expect(await env.BUCKET.head(key)).not.toBeNull();
		await env.BUCKET.delete(key);
	});

	it("DELETE /clips/:id keeps the clip when Mux refuses", async () => {
		const { id } = await playable();
		stubMux();
		const { clip } = await api.json<{ clip: Clip }>(
			`/api/videos/${id}/clips`,
			{ method: "POST", body: { start: 0, end: 1 } },
			201,
		);
		vi.stubGlobal("fetch", async () => Response.json({ error: { messages: ["nope"] } }, { status: 500 }));
		const res = await api.call(`/api/clips/${clip.id}`, { method: "DELETE" });
		expect(res.status).toBe(502);
		expect(await db().select().from(clips).where(eq(clips.id, clip.id))).toHaveLength(1);
	});
});

function makeVars(vars: Partial<Env>): Env {
	return {
		...env,
		R2_ENDPOINT: "https://acct.r2.cloudflarestorage.com",
		R2_BUCKET_NAME: "kinema-test",
		R2_ACCESS_KEY_ID: "AKIDTEST",
		R2_SECRET_ACCESS_KEY: "test-secret",
		MUX_TOKEN_ID: "mux-token-id",
		MUX_TOKEN_SECRET: "mux-token-secret",
		...vars,
	} as Env;
}

// ---------------------------------------------------------------------------

describe("timeline interchange", () => {
	async function cutWithNotes() {
		const { team } = await setup();
		const folder = await seedFolder(team.id, "Edit");
		const cut = await seedVideo(folder, {
			kind: "cut",
			title: "Launch v3",
			durationSeconds: 60,
			frameRate: 25,
		});
		await readyFile(cut, "source", { filename: "Launch_v3.mov" });
		const author = await userId(MEMBER);
		const now = Date.now();
		await db()
			.insert(comments)
			.values([
				{
					id: "c1",
					videoId: cut,
					authorId: author,
					text: "Logo too small\nmake it bigger",
					timestampSeconds: 4,
					resolved: false,
					createdAt: now,
					updatedAt: now,
				},
				{
					id: "c2",
					videoId: cut,
					authorId: author,
					text: "Music dip",
					timestampSeconds: 10,
					rangeStart: 10,
					rangeEnd: 12,
					resolved: true,
					createdAt: now,
					updatedAt: now,
				},
				{
					id: "c3",
					videoId: cut,
					authorId: author,
					text: "agreed",
					timestampSeconds: 4,
					parentId: "c1",
					resolved: false,
					createdAt: now,
					updatedAt: now,
				},
			] as (typeof comments.$inferInsert)[]);
		return { team, folder, cut };
	}

	it("exports comments as markers in every format", async () => {
		const { cut } = await cutWithNotes();
		const otio = await api.json<{ OTIO_SCHEMA: string }>(`/api/videos/${cut}/timeline?format=otio`);
		expect(otio.OTIO_SCHEMA).toMatch(/^Timeline\./);
		expect(JSON.stringify(otio)).toContain("Logo too small");

		const edl = await api.call(`/api/videos/${cut}/timeline?format=edl`);
		expect(edl.headers.get("content-type")).toContain("text/plain");
		expect(edl.headers.get("content-disposition")).toBe('attachment; filename="Launch_v3.edl"');
		const text = await edl.text();
		expect(text).toContain("* LOC: 00:00:04:00 RED");
		expect(text).toContain("GREEN");

		const open = await (await api.call(`/api/videos/${cut}/timeline?format=csv&status=open`)).text();
		expect(open).toContain("Logo too small");
		expect(open).not.toContain("Music dip");
		for (const format of ["fcpxml", "xmeml"]) {
			const res = await api.call(`/api/videos/${cut}/timeline?format=${format}`);
			expect(res.status).toBe(200);
			expect(res.headers.get("content-type")).toContain("application/xml");
		}
		expect((await api.call(`/api/videos/${cut}/timeline?format=aaf`)).status).toBe(400);
	});

	it("imports an EDL: links the cut to matched raw clips and reports the rest", async () => {
		const { team, folder, cut } = await cutWithNotes();
		const shoot = await seedFolder(team.id, "Shoot");
		const raw = async (name: string, start: string, folderId = shoot) => {
			const id = await seedVideo(folderId, { kind: "raw", title: name, durationSeconds: 60, frameRate: 25 });
			await readyFile(id, "source", {
				filename: `${name}.MP4`,
				camera: { clipName: name, startTimecode: start, timecodeRate: 25, frameRate: 25 },
			});
			return id;
		};
		const c13 = await raw("C0013", "10:00:00:00");
		const c14 = await raw("C0014", "11:00:00:00");
		const old = await raw("C0001", "09:00:00:00");
		await db().insert(videoLinks).values({ cutId: cut, rawId: old, createdAt: Date.now() });
		const edl = [
			"TITLE: Launch v3",
			"FCM: NON-DROP FRAME",
			"",
			"001  C0013    V     C        10:00:05:00 10:00:09:00 01:00:00:00 01:00:04:00",
			"* FROM CLIP NAME: C0013.MP4",
			"002  C0014    V     C        11:00:01:00 11:00:03:00 01:00:04:00 01:00:06:00",
			"* FROM CLIP NAME: C0014.MP4",
			"003  C0099    V     C        12:00:00:00 12:00:01:00 01:00:06:00 01:00:07:00",
			"* FROM CLIP NAME: C0099.MP4",
			"",
		].join("\n");

		type ImportResult = {
			matched: {
				clip: { name: string | null; sourceIn: string };
				video: Video;
				matchedBy: string;
				sourceInSeconds: number;
			}[];
			unmatched: { clip: { name: string | null }; reason: string }[];
			links: Video[];
			applied: boolean;
		};
		const dry = await api.json<ImportResult>(`/api/videos/${cut}/timeline?dryRun=true`, {
			method: "POST",
			as: MEMBER,
			body: { format: "edl", content: edl, frameRate: 25 },
		});
		expect(dry.applied).toBe(false);
		expect(dry.matched.map((m) => [m.video.id, m.matchedBy, m.sourceInSeconds, m.clip.sourceIn])).toEqual([
			[c13, "clip_name_timecode", 5, "10:00:05:00"],
			[c14, "clip_name_timecode", 1, "11:00:01:00"],
		]);
		expect(dry.unmatched.map((u) => u.reason)).toEqual(["no_candidate"]);
		expect(dry.links.map((v) => v.id)).toEqual([old]);

		const applied = await api.json<ImportResult>(`/api/videos/${cut}/timeline`, {
			method: "POST",
			as: MEMBER,
			body: { format: "edl", content: edl, frameRate: 25 },
		});
		expect(applied.applied).toBe(true);
		expect(applied.links.map((v) => v.id).sort()).toEqual([c13, c14].sort());
		const updated = (await db().select().from(events)).filter((e) => e.type === "video.updated");
		expect(updated).toHaveLength(1);

		// Only cuts; malformed input is a 400 with the line.
		const bad = await api.call(`/api/videos/${cut}/timeline`, {
			method: "POST",
			body: { format: "edl", content: "001  C0013  V  C  nonsense\n" },
		});
		expect(bad.status).toBe(400);
		expect(
			(
				await api.call(`/api/videos/${c13}/timeline`, {
					method: "POST",
					body: { format: "edl", content: edl },
				})
			).status,
		).toBe(400);

		// A key limited to the edit folder can't match (or unlink) raws it can't see.
		await db().delete(videoLinks);
		const limited = await seedKey(MEMBER, ["videos:read", "timeline:write"], { folderIds: [folder] });
		const leaky = await api.json<ImportResult>(
			`/api/videos/${cut}/timeline`,
			withKey(limited, { method: "POST", body: { format: "edl", content: edl, frameRate: 25 } }),
		);
		expect(leaky.matched).toEqual([]);
		expect(leaky.unmatched.map((u) => u.reason)).toEqual(["no_candidate", "no_candidate", "no_candidate"]);
		expect(await db().select().from(videoLinks)).toEqual([]);
	});
});
