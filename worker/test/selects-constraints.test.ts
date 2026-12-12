// Folder- and kind-limited API keys must not see selects, stringout items or
// collection members on videos outside their limits, through any path: lists
// and their filters, single reads, expansions, exports, smart collection
// evaluation, batch and events. Every response is scanned for the ids and
// names of hidden things.
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { ApiKeySecretResponse, BatchResponse, EventListResponse } from "#shared/api.ts";
import type { ListResponse, Video } from "#shared/contract.ts";
import type { Collection, Select, Stringout } from "#shared/schemas/selects.ts";
import { getDb } from "../db/client.ts";
import { collections, collectionVideos, selects, stringoutItems, stringouts } from "../db/schema/selects.ts";
import { call, checkResponse, createFolder, createVideo, json, resetTables, setup } from "./api-helpers.ts";

const API_HOST = "kinema-api.test";

beforeEach(async () => {
	await resetTables();
	const db = getDb(env);
	await db.batch([
		db.delete(selects),
		db.delete(stringouts),
		db.delete(stringoutItems),
		db.delete(collections),
		db.delete(collectionVideos),
	]);
});

async function post<T>(path: string, body: unknown, status = 201): Promise<T> {
	return json<T>(path, { method: "POST", body }, status);
}

/**
 * "Needle A" (the key's folder) holds a cut and a raw clip; "Needle B" a raw
 * clip. Selects on all three; stringouts and collections in A, in B and at
 * team level, each mixing visible and hidden videos.
 */
async function world() {
	await setup();
	const a = await createFolder("Needle A");
	const b = await createFolder("Needle B secret");
	const cutA = await createVideo(a.id, { kind: "cut", title: "Needle cut A" });
	const rawA = await createVideo(a.id, { kind: "raw", title: "Needle raw A" });
	const rawB = await createVideo(b.id, { kind: "raw", title: "Needle raw B secret" });
	const mark = async (videoId: string, name: string) =>
		(await post<{ select: Select }>("/api/selects", { videoId, start: 0, end: 1, name, tags: ["needle"] }))
			.select;
	const sA = await mark(rawA.id, "Select on raw A");
	const sCut = await mark(cutA.id, "Select on cut A");
	const sB = await mark(rawB.id, "Select on raw B secret");
	const stringout = async (name: string, folderId: string | null, ids: string[]) =>
		(
			await post<{ stringout: Stringout }>("/api/stringouts", {
				name,
				folderId,
				items: ids.map((selectId) => ({ selectId })),
			})
		).stringout;
	const s1 = await stringout("Stringout in A", a.id, [sA.id, sB.id, sCut.id]);
	const s2 = await stringout("Stringout team secret", null, [sA.id]);
	const s3 = await stringout("Stringout in B secret", b.id, [sB.id]);
	const collection = async (body: Record<string, unknown>) =>
		(await post<{ collection: Collection }>("/api/collections", body)).collection;
	const manual = await collection({
		kind: "manual",
		name: "Manual in A",
		folderId: a.id,
		videoIds: [rawB.id, rawA.id],
	});
	const smart = await collection({
		kind: "smart",
		name: "Smart in A",
		folderId: a.id,
		filter: { kind: "raw" },
	});
	const teamLevel = await collection({ kind: "manual", name: "Collection team secret", videoIds: [rawA.id] });
	const inB = await collection({ kind: "smart", name: "Collection in B secret", folderId: b.id, filter: {} });
	return { a, b, cutA, rawA, rawB, sA, sCut, sB, s1, s2, s3, manual, smart, teamLevel, inB };
}
type World = Awaited<ReturnType<typeof world>>;

function keyCaller(secret: string) {
	const headers = { authorization: `Bearer ${secret}` };
	async function get<T>(path: string): Promise<{ body: T; text: string; res: Response }> {
		const res = await call(path, { host: API_HOST, headers });
		const text = await res.text();
		if (res.status !== 200) throw new Error(`GET ${path}: ${res.status} ${text}`);
		let body = text as T;
		if ((res.headers.get("content-type") ?? "").includes("json")) {
			body = JSON.parse(text) as T;
			checkResponse("GET", path, res.status, body);
		}
		return { body, text, res };
	}
	async function status(path: string, method = "GET", body?: unknown): Promise<number> {
		const res = await call(path, { host: API_HOST, method, body, headers });
		await res.body?.cancel();
		return res.status;
	}
	function raw(path: string, method = "GET", body?: unknown): Promise<Response> {
		return call(path, { host: API_HOST, method, body, headers });
	}
	return { get, status, raw };
}

function expectNoLeak(text: string, hidden: readonly string[], where: string) {
	for (const value of hidden) expect(text, `${where} leaks ${value}`).not.toContain(value);
}

async function createKey(constraints: Record<string, unknown>) {
	const { secret } = await post<ApiKeySecretResponse>("/api/keys", {
		name: "limited",
		preset: "full",
		constraints,
	});
	return keyCaller(secret);
}

describe("folder-limited key", () => {
	let w: World;
	let key: ReturnType<typeof keyCaller>;
	let hidden: string[];

	beforeEach(async () => {
		w = await world();
		key = await createKey({ folderIds: [w.a.id] });
		hidden = [
			w.b.id,
			"Needle B secret",
			w.rawB.id,
			"Needle raw B secret",
			w.sB.id,
			"Select on raw B secret",
			w.s2.id,
			"Stringout team secret",
			w.s3.id,
			"Stringout in B secret",
			w.teamLevel.id,
			"Collection team secret",
			w.inB.id,
			"Collection in B secret",
		];
	});

	it("lists and reads only selects on visible videos, whatever the filters", async () => {
		for (const query of [
			"",
			"expand=video,folder",
			`video=${w.rawB.id}`,
			`stack=${w.rawB.id}`,
			`folder=${w.b.id}`,
			`ancestor=${w.b.id}`,
			`ids=${w.sB.id},${w.sA.id}`,
			"tag=needle",
			"q=secret",
			"kind=raw",
		]) {
			const { body, text } = await key.get<ListResponse<Select>>(`/api/selects?${query}`);
			expectNoLeak(text, hidden, `GET /selects?${query}`);
			for (const s of body.data) expect([w.sA.id, w.sCut.id], query).toContain(s.id);
		}
		expect((await key.get<ListResponse<Select>>("/api/selects")).body.data).toHaveLength(2);
		expect(await key.status(`/api/selects/${w.sB.id}`)).toBe(404);
		expect(await key.status(`/api/selects/${w.sB.id}`, "PATCH", { name: "x" })).toBe(404);
		expect(await key.status(`/api/selects/${w.sB.id}`, "DELETE")).toBe(404);
		const one = await key.get(`/api/selects/${w.sA.id}?expand=video,folder`);
		expectNoLeak(one.text, hidden, "GET /selects/:id?expand");
	});

	it("can't mark selects on hidden videos, one by one or in bulk", async () => {
		expect(await key.status("/api/selects", "POST", { videoId: w.rawB.id, start: 0, end: 1 })).toBe(403);
		expect(
			await key.status("/api/selects/bulk", "POST", {
				create: [
					{ videoId: w.rawA.id, start: 0, end: 1 },
					{ videoId: w.rawB.id, start: 0, end: 1 },
				],
			}),
		).toBe(403);
		expect(await key.status("/api/selects", "POST", { videoId: w.rawA.id, start: 0, end: 1 })).toBe(201);
	});

	it("sees stringouts in its folders, with hidden items left out and counted", async () => {
		const list = await key.get<ListResponse<Stringout>>("/api/stringouts?expand=items");
		expectNoLeak(list.text, hidden, "GET /stringouts");
		expect(list.body.data.map((s) => s.id)).toEqual([w.s1.id]);

		const one = await key.get<{ stringout: Stringout }>(`/api/stringouts/${w.s1.id}`);
		expectNoLeak(one.text, hidden, "GET /stringouts/:id");
		expect(one.body.stringout).toMatchObject({ itemCount: 3, hiddenItemCount: 1, missingItemCount: 0 });
		expect(one.body.stringout.items?.map((i) => [i.position, i.selectId])).toEqual([
			[0, w.sA.id],
			[2, w.sCut.id],
		]);
		for (const id of [w.s2.id, w.s3.id]) expect(await key.status(`/api/stringouts/${id}`)).toBe(404);
		expect(await key.status(`/api/stringouts/${w.s2.id}/timeline`)).toBe(404);

		for (const format of ["otio", "edl", "csv"]) {
			const exported = await key.get(`/api/stringouts/${w.s1.id}/timeline?format=${format}`);
			expectNoLeak(exported.text, hidden, `timeline ${format}`);
			expect(exported.res.headers.get("kinema-hidden-items")).toBe("1");
		}
	});

	it("can't replace items it can't see, use hidden selects, or file outside its folders", async () => {
		expect(
			await key.status(`/api/stringouts/${w.s1.id}/items`, "PUT", { items: [{ selectId: w.sA.id }] }),
		).toBe(403);
		expect(
			await key.status(`/api/stringouts/${w.s1.id}/items`, "POST", { items: [{ selectId: w.sB.id }] }),
		).toBe(403);
		const appended = await key.raw(`/api/stringouts/${w.s1.id}/items`, "POST", {
			items: [{ selectId: w.sA.id }],
		});
		const text = await appended.text();
		expect(appended.status).toBe(200);
		expectNoLeak(text, hidden, "POST /stringouts/:id/items");
		expect((JSON.parse(text) as { stringout: Stringout }).stringout).toMatchObject({
			itemCount: 4,
			hiddenItemCount: 1,
		});

		expect(await key.status("/api/stringouts", "POST", { name: "Top" })).toBe(403);
		expect(await key.status("/api/stringouts", "POST", { name: "B", folderId: w.b.id })).toBe(403);
		expect(
			await key.status("/api/stringouts", "POST", {
				name: "Mine",
				folderId: w.a.id,
				items: [{ selectId: w.sB.id }],
			}),
		).toBe(403);
		expect(await key.status(`/api/stringouts/${w.s1.id}`, "PATCH", { folderId: null })).toBe(403);
		const mine = await key.raw("/api/stringouts", "POST", {
			name: "Mine",
			folderId: w.a.id,
			items: [{ selectId: w.sA.id }],
		});
		expect(mine.status).toBe(201);
		await mine.body?.cancel();
	});

	it("sees collections in its folders, members and smart results filtered to its folders", async () => {
		const list = await key.get<ListResponse<Collection>>("/api/collections");
		expectNoLeak(list.text, hidden, "GET /collections");
		expect(list.body.data.map((c) => c.id).sort()).toEqual([w.manual.id, w.smart.id].sort());

		const manual = await key.get<{ collection: Collection }>(`/api/collections/${w.manual.id}`);
		expectNoLeak(manual.text, hidden, "GET /collections/:manual");
		expect(manual.body.collection).toMatchObject({
			videoIds: [w.rawA.id],
			videoCount: 1,
			hiddenVideoCount: 1,
		});

		for (const id of [w.manual.id, w.smart.id]) {
			const videos = await key.get<ListResponse<Video>>(`/api/collections/${id}/videos`);
			expectNoLeak(videos.text, hidden, `GET /collections/${id}/videos`);
			expect(videos.body.data.map((v) => v.id)).toEqual([w.rawA.id]);
		}
		// The same smart collection read by its unconstrained creator sees both raw clips.
		const all = await json<ListResponse<Video>>(`/api/collections/${w.smart.id}/videos`);
		expect(all.data.map((v) => v.id).sort()).toEqual([w.rawA.id, w.rawB.id].sort());

		for (const id of [w.teamLevel.id, w.inB.id]) {
			expect(await key.status(`/api/collections/${id}`)).toBe(404);
			expect(await key.status(`/api/collections/${id}/videos`)).toBe(404);
		}
		expect(await key.status(`/api/collections/${w.manual.id}/videos`, "POST", { add: [w.rawB.id] })).toBe(
			403,
		);
		expect(
			await key.status("/api/collections", "POST", {
				kind: "manual",
				name: "x",
				folderId: w.a.id,
				videoIds: [w.rawB.id],
			}),
		).toBe(403);
		expect(await key.status("/api/collections", "POST", { kind: "smart", name: "x", filter: {} })).toBe(403);
	});

	it("leaks nothing through batch or events", async () => {
		const res = await key.raw("/api/batch", "POST", {
			requests: [
				{ method: "GET", path: `/selects/${w.sB.id}` },
				{ method: "GET", path: "/selects?expand=video,folder" },
				{ method: "GET", path: `/stringouts/${w.s1.id}` },
				{ method: "GET", path: `/stringouts/${w.s3.id}/timeline?format=edl` },
				{ method: "GET", path: `/collections/${w.smart.id}/videos` },
				{ method: "GET", path: `/collections/${w.teamLevel.id}` },
			],
		});
		const text = await res.text();
		expect(res.status).toBe(200);
		expectNoLeak(text, hidden, "POST /batch");
		const statuses = (JSON.parse(text) as BatchResponse).results.map((r) => r.status);
		expect(statuses).toEqual([404, 200, 200, 404, 200, 404]);

		const events = await key.get<EventListResponse>("/api/events?limit=200");
		expectNoLeak(events.text, hidden, "GET /events");
		const types = events.body.data.map((e) => e.type);
		expect(types.filter((t) => t === "select.created")).toHaveLength(2);
		expect(types.filter((t) => t === "stringout.created")).toHaveLength(1);
		expect(types.filter((t) => t === "collection.created")).toHaveLength(2);
	});
});

describe("kind-limited key", () => {
	it("sees only selects, items and members on its kind of video", async () => {
		const w = await world();
		const key = await createKey({ videoKinds: ["cut"] });
		const hidden = [w.sA.id, "Select on raw A", w.sB.id, "Select on raw B secret", w.rawA.id, w.rawB.id];
		const list = await key.get<ListResponse<Select>>("/api/selects?expand=video");
		expectNoLeak(list.text, hidden, "GET /selects");
		expect(list.body.data.map((s) => s.id)).toEqual([w.sCut.id]);
		const one = await key.get<{ stringout: Stringout }>(`/api/stringouts/${w.s1.id}`);
		expectNoLeak(one.text, hidden, "GET /stringouts/:id");
		expect(one.body.stringout).toMatchObject({ itemCount: 3, hiddenItemCount: 2 });
		// Team-level containers are visible to a key without a folder limit.
		const teamLevel = await key.get<{ collection: Collection }>(`/api/collections/${w.teamLevel.id}`);
		expect(teamLevel.body.collection).toMatchObject({ videoIds: [], hiddenVideoCount: 1 });
		const smart = await key.get<ListResponse<Video>>(`/api/collections/${w.smart.id}/videos`);
		expect(smart.body.data).toEqual([]);
		expect(await key.status(`/api/selects/${w.sA.id}`)).toBe(404);
	});
});

describe("scopes", () => {
	it("needs selects:* and collections:* scopes; read-only keys only read", async () => {
		const w = await world();
		const { secret } = await post<ApiKeySecretResponse>("/api/keys", { name: "ro", preset: "read-only" });
		const ro = keyCaller(secret);
		expect((await ro.get<ListResponse<Select>>("/api/selects")).body.data).toHaveLength(3);
		expect(await ro.status(`/api/collections/${w.smart.id}/videos`)).toBe(200);
		expect(await ro.status("/api/selects", "POST", { videoId: w.rawA.id, start: 0, end: 1 })).toBe(403);
		expect(await ro.status(`/api/selects/${w.sA.id}`, "DELETE")).toBe(403);
		expect(await ro.status("/api/collections", "POST", { kind: "manual", name: "x" })).toBe(403);

		const { secret: noVideos } = await post<ApiKeySecretResponse>("/api/keys", {
			name: "collections only",
			scopes: ["collections:read"],
		});
		const narrow = keyCaller(noVideos);
		expect(await narrow.status(`/api/collections/${w.manual.id}`)).toBe(200);
		expect(await narrow.status(`/api/collections/${w.manual.id}/videos`)).toBe(403);
		expect(await narrow.status("/api/selects")).toBe(403);
	});
});
