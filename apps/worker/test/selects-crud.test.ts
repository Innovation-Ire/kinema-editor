// Selects, stringouts and collections through the API as Access users:
// create/read/update/delete, validation, filters, paging, expand, bulk,
// etags/If-Match, dry runs and the events each write records.
import { env } from "cloudflare:test";
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { EventListResponse } from "#shared/api.ts";
import type { ListResponse, Video } from "#shared/contract.ts";
import type {
	BulkSelectsResult,
	Collection,
	ContainerDeleteResult,
	Select,
	SelectDeleteResult,
	SelectExpanded,
	Stringout,
} from "#shared/schemas/selects.ts";
import { getDb } from "../db/client.ts";
import { collections, collectionVideos, selects, stringoutItems, stringouts } from "../db/schema/selects.ts";
import { events, videoFiles, videos } from "../db/schema.ts";
import {
	call,
	createFolder,
	json,
	resetTables,
	seedFolder,
	seedVideo,
	setup,
	VIEWER,
} from "./api-helpers.ts";

async function resetAll() {
	await resetTables();
	const db = getDb(env);
	await db.batch([
		db.delete(selects),
		db.delete(stringouts),
		db.delete(stringoutItems),
		db.delete(collections),
		db.delete(collectionVideos),
	]);
}

beforeEach(resetAll);

async function world() {
	const { team } = await setup();
	const root = await seedFolder(team.id, "Launch");
	const day1 = await seedFolder(team.id, "Day 1", root);
	const other = await seedFolder(team.id, "Other");
	const rawA = await seedVideo(day1, { kind: "raw", title: "A001_C014", durationSeconds: 60, frameRate: 24 });
	const rawB = await seedVideo(day1, { kind: "raw", title: "A002_C003", durationSeconds: 30, frameRate: 25 });
	const cut = await seedVideo(root, {
		kind: "cut",
		title: "Launch film",
		durationSeconds: 90,
		frameRate: 24,
	});
	const elsewhere = await seedVideo(other, {
		kind: "raw",
		title: "B001",
		durationSeconds: 10,
		frameRate: null,
	});
	const db = getDb(env);
	await db.update(videos).set({ frameRate: null }).where(eq(videos.id, elsewhere));
	await db
		.update(videoFiles)
		.set({ filename: "A001_C014.mov", status: "ready" })
		.where(and(eq(videoFiles.videoId, rawA), eq(videoFiles.role, "source")));
	return { team, root, day1, other, rawA, rawB, cut, elsewhere };
}

/** Creates a select, then lets the clock move so creation order is unambiguous. */
async function mark(body: Record<string, unknown>): Promise<Select> {
	await new Promise((resolve) => setTimeout(resolve, 3));
	const { select } = await json<{ select: Select }>("/api/selects", { method: "POST", body }, 201);
	return select;
}

async function eventTypes(): Promise<string[]> {
	const { data } = await json<EventListResponse>("/api/events?limit=200");
	return data.map((e) => e.type);
}

describe("selects", () => {
	it("creates, reads, updates and deletes a select with timecodes, tags and colour", async () => {
		const w = await world();
		const created = await mark({
			videoId: w.rawA,
			start: "00:00:12:12",
			end: 18.25,
			name: "Hero line",
			note: "Best read",
			tags: ["Hero", "interview", "hero"],
			color: "green",
		});
		expect(created).toMatchObject({
			videoId: w.rawA,
			folderId: w.day1,
			videoKind: "raw",
			start: 12.5,
			end: 18.25,
			durationSeconds: 5.75,
			startTimecode: "00:00:12:12",
			endTimecode: "00:00:18:06",
			tags: ["Hero", "interview"],
			color: "green",
			createdBy: { via: null },
		});

		const named = await mark({ videoId: w.rawB, start: 1, end: 2 });
		expect(named.name).toBe("A002_C003 00:00:01:00");

		const got = await json<{ select: SelectExpanded }>(`/api/selects/${created.id}?expand=video,folder`);
		expect(got.select.video?.id).toBe(w.rawA);
		expect(got.select.folder?.path.map((p) => p.name)).toEqual(["Launch", "Day 1"]);

		const res = await call(`/api/selects/${created.id}`, {
			method: "PATCH",
			body: { name: "Stale" },
			headers: { "If-Match": "1" },
		});
		expect(res.status).toBe(412);

		const dry = await json<{ select: Select }>(`/api/selects/${created.id}?dryRun=true`, {
			method: "PATCH",
			body: { end: 17.5, tags: [] },
		});
		expect(dry.select).toMatchObject({ end: 17.5, tags: [] });
		const still = await json<{ select: Select }>(`/api/selects/${created.id}`);
		expect(still.select).toMatchObject({ end: 18.25, tags: ["Hero", "interview"], etag: created.etag });

		const updated = await json<{ select: Select }>(`/api/selects/${created.id}`, {
			method: "PATCH",
			body: { end: 17.5, color: null },
			headers: { "If-Match": `"${created.etag}"` },
		});
		expect(updated.select).toMatchObject({ end: 17.5, color: null });
		expect(updated.select.etag).not.toBe(created.etag);

		const unchanged = await json<{ select: Select }>(`/api/selects/${created.id}`, {
			method: "PATCH",
			body: { end: 17.5 },
		});
		expect(unchanged.select.etag).toBe(updated.select.etag);

		const dryDelete = await json<SelectDeleteResult>(`/api/selects/${created.id}?dryRun=true`, {
			method: "DELETE",
		});
		expect(dryDelete).toMatchObject({ dryRun: true, deleted: false });
		await json(`/api/selects/${created.id}`, { method: "DELETE" });
		expect((await call(`/api/selects/${created.id}`)).status).toBe(404);

		const types = await eventTypes();
		expect(types.filter((t) => t === "select.created")).toHaveLength(2);
		expect(types.filter((t) => t === "select.updated")).toHaveLength(1);
		expect(types).toContain("select.deleted");
	});

	it("validates ranges against the video's duration and frame rate", async () => {
		const w = await world();
		const bad = async (body: Record<string, unknown>, code: string, status = 400) => {
			const res = await call("/api/selects", { method: "POST", body });
			const text = await res.text();
			expect(res.status, text).toBe(status);
			expect((JSON.parse(text) as { error: { code: string } }).error.code).toBe(code);
		};
		await bad({ videoId: w.rawA, start: 5, end: 5 }, "invalid_body");
		await bad({ videoId: w.rawA, start: 10, end: 2 }, "invalid_body");
		await bad({ videoId: w.rawA, start: 50, end: 61 }, "invalid_body");
		await bad({ videoId: w.rawA, start: -1, end: 2 }, "invalid_body");
		await bad({ videoId: w.rawA, start: "00:00:01:30", end: 5 }, "invalid_timecode");
		await bad({ videoId: w.elsewhere, start: "00:00:01:10", end: 5 }, "invalid_timecode");
		await bad({ videoId: "v_missing", start: 0, end: 1 }, "not_found", 404);
		await mark({ videoId: w.rawA, start: 0, end: 60 });
		await mark({ videoId: w.elsewhere, start: "00:00:01.500", end: 2 });
		const select = await mark({ videoId: w.rawA, start: 10, end: 20 });
		const res = await call(`/api/selects/${select.id}`, { method: "PATCH", body: { start: 25 } });
		expect(res.status).toBe(400);

		const viewer = await call("/api/selects", {
			as: VIEWER,
			method: "POST",
			body: { videoId: w.rawA, start: 0, end: 1 },
		});
		expect(viewer.status).toBe(403);
	});

	it("filters, sorts and pages the team-wide list", async () => {
		const w = await world();
		const a = await mark({
			videoId: w.rawA,
			start: 20,
			end: 25,
			name: "Wide reveal",
			tags: ["broll"],
			color: "blue",
		});
		const b = await mark({
			videoId: w.rawA,
			start: 5,
			end: 8,
			name: "Hero line",
			note: "laughs",
			tags: ["Hero"],
		});
		const c = await mark({ videoId: w.rawB, start: 1, end: 2, name: "Pickup", tags: ["hero", "pickup"] });
		const d = await mark({ videoId: w.cut, start: 80, end: 88, name: "Title card" });
		const e = await mark({ videoId: w.elsewhere, start: 1, end: 2, name: "Elsewhere" });

		const ids = async (query: string) =>
			(await json<ListResponse<SelectExpanded>>(`/api/selects?${query}`)).data.map((s) => s.id);
		expect(await ids("")).toEqual([e.id, d.id, c.id, b.id, a.id]);
		expect(await ids(`video=${w.rawA}&sort=time`)).toEqual([b.id, a.id]);
		expect(await ids(`folder=${w.day1}&sort=created`)).toEqual([a.id, b.id, c.id]);
		expect((await ids(`ancestor=${w.root}`)).sort()).toEqual([a.id, b.id, c.id, d.id].sort());
		expect(await ids(`stack=${w.cut}`)).toEqual([d.id]);
		expect((await ids("tag=HERO")).sort()).toEqual([b.id, c.id].sort());
		expect((await ids("tag=broll,pickup")).sort()).toEqual([a.id, c.id].sort());
		expect(await ids("q=laugh")).toEqual([b.id]);
		expect(await ids("q=pick")).toEqual([c.id]);
		expect(await ids("kind=cut")).toEqual([d.id]);
		expect(await ids("color=blue")).toEqual([a.id]);
		expect((await ids(`ids=${a.id},${e.id},nope`)).sort()).toEqual([a.id, e.id].sort());
		expect(await ids("sort=name&limit=2")).toEqual([e.id, b.id]);
		expect((await ids("createdBy=me")).length).toBe(5);

		const first = await json<ListResponse<Select>>("/api/selects?limit=2&sort=created");
		expect(first.data.map((s) => s.id)).toEqual([a.id, b.id]);
		const second = await json<ListResponse<Select>>(
			`/api/selects?limit=2&sort=created&cursor=${first.nextCursor}`,
		);
		expect(second.data.map((s) => s.id)).toEqual([c.id, d.id]);
		const third = await json<ListResponse<Select>>(
			`/api/selects?limit=2&sort=created&cursor=${second.nextCursor}`,
		);
		expect(third.data.map((s) => s.id)).toEqual([e.id]);
		expect(third.nextCursor).toBeNull();

		const expanded = await json<ListResponse<SelectExpanded>>(
			`/api/selects?video=${w.rawB}&expand=video,folder`,
		);
		expect(expanded.data[0]?.video?.title).toBe("A002_C003");
		expect(expanded.data[0]?.folder?.id).toBe(w.day1);
		expect((await call("/api/selects?expand=nope")).status).toBe(400);
	});

	it("bulk-creates all or nothing, with a dry run", async () => {
		const w = await world();
		const body = {
			create: Array.from({ length: 40 }, (_, i) => ({
				videoId: w.rawA,
				start: i,
				end: i + 0.5,
				tags: ["take"],
			})),
		};
		const dry = await json<BulkSelectsResult>("/api/selects/bulk?dryRun=true", { method: "POST", body });
		expect(dry.created).toHaveLength(40);
		expect((await json<ListResponse<Select>>("/api/selects")).data).toHaveLength(0);

		const done = await json<BulkSelectsResult>("/api/selects/bulk", { method: "POST", body });
		expect(done.created.map((s) => s.start)).toEqual(body.create.map((c) => c.start));
		expect((await json<ListResponse<Select>>("/api/selects?limit=200")).data).toHaveLength(40);
		expect((await eventTypes()).filter((t) => t === "select.created")).toHaveLength(40);

		const failing = await call("/api/selects/bulk", {
			method: "POST",
			body: {
				create: [
					{ videoId: w.rawA, start: 0, end: 1 },
					{ videoId: w.rawA, start: 70, end: 80 },
				],
			},
		});
		expect(failing.status).toBe(400);
		expect(await failing.text()).toContain("create.1");
		expect((await json<ListResponse<Select>>("/api/selects?limit=200")).data).toHaveLength(40);
	});
});

describe("stringouts", () => {
	it("creates, reorders, appends, inserts, exports and deletes", async () => {
		const w = await world();
		const a = await mark({ videoId: w.rawA, start: 1, end: 3, name: "A" });
		const b = await mark({ videoId: w.rawB, start: 2, end: 4, name: "B" });
		const c = await mark({ videoId: w.cut, start: 10, end: 11, name: "C" });

		const { stringout } = await json<{ stringout: Stringout }>(
			"/api/stringouts",
			{
				method: "POST",
				body: {
					name: "Pulls",
					folderId: w.root,
					items: [{ selectId: a.id, note: "open" }, { selectId: b.id }],
				},
			},
			201,
		);
		expect(stringout.items?.map((i) => [i.position, i.selectId, i.note])).toEqual([
			[0, a.id, "open"],
			[1, b.id, null],
		]);
		expect(stringout).toMatchObject({
			folderId: w.root,
			itemCount: 2,
			hiddenItemCount: 0,
			durationSeconds: 4,
		});

		const stale = await call(`/api/stringouts/${stringout.id}/items`, {
			method: "PUT",
			body: { items: [] },
			headers: { "If-Match": "1" },
		});
		expect(stale.status).toBe(412);

		const swapped = await json<{ stringout: Stringout }>(`/api/stringouts/${stringout.id}/items`, {
			method: "PUT",
			body: { items: [{ selectId: b.id }, { selectId: a.id }] },
			headers: { "If-Match": stringout.etag },
		});
		expect(swapped.stringout.items?.map((i) => i.selectId)).toEqual([b.id, a.id]);

		const appended = await json<{ stringout: Stringout }>(`/api/stringouts/${stringout.id}/items`, {
			method: "POST",
			body: { items: [{ selectId: c.id }] },
		});
		expect(appended.stringout.items?.map((i) => i.selectId)).toEqual([b.id, a.id, c.id]);
		const inserted = await json<{ stringout: Stringout }>(`/api/stringouts/${stringout.id}/items`, {
			method: "POST",
			body: { items: [{ selectId: c.id, note: "again" }], at: 0 },
		});
		expect(inserted.stringout.items?.map((i) => i.selectId)).toEqual([c.id, b.id, a.id, c.id]);

		const missing = await call(`/api/stringouts/${stringout.id}/items`, {
			method: "POST",
			body: { items: [{ selectId: "s_missing" }] },
		});
		expect(missing.status).toBe(404);

		const renamed = await json<{ stringout: Stringout }>(`/api/stringouts/${stringout.id}`, {
			method: "PATCH",
			body: { name: "Pulls v2", folderId: null },
			headers: { "If-Match": inserted.stringout.etag },
		});
		expect(renamed.stringout).toMatchObject({ name: "Pulls v2", folderId: null });
		expect(
			(
				await call(`/api/stringouts/${stringout.id}`, {
					method: "PATCH",
					body: { folderId: "f_missing" },
				})
			).status,
		).toBe(400);

		const list = await json<ListResponse<Stringout>>("/api/stringouts?q=pulls");
		expect(list.data.map((s) => s.id)).toEqual([stringout.id]);
		expect(list.data[0]?.items).toBeUndefined();
		const withItems = await json<ListResponse<Stringout>>("/api/stringouts?expand=items");
		expect(withItems.data[0]?.items).toHaveLength(4);
		expect((await json<ListResponse<Stringout>>(`/api/stringouts?folder=${w.root}`)).data).toHaveLength(0);

		const otio = await json<Record<string, unknown>>(`/api/stringouts/${stringout.id}/timeline`);
		expect(otio.OTIO_SCHEMA).toBe("Timeline.1");
		const edl = await call(`/api/stringouts/${stringout.id}/timeline?format=edl`);
		expect(edl.headers.get("content-type")).toContain("text/plain");
		const edlText = await edl.text();
		expect(edlText).toContain("FCM: NON-DROP FRAME");
		expect(edlText).toContain("* FROM CLIP NAME: A001_C014.mov");
		const csv = await call(`/api/stringouts/${stringout.id}/timeline?format=csv`);
		expect(csv.headers.get("content-type")).toContain("text/csv");
		expect((await csv.text()).split("\r\n")).toHaveLength(6);

		// Deleting a select takes it out of the stringout.
		const dry = await json<SelectDeleteResult>(`/api/selects/${c.id}?dryRun=true`, { method: "DELETE" });
		expect(dry).toMatchObject({ stringoutIds: [stringout.id], removesItems: 2 });
		await json(`/api/selects/${c.id}`, { method: "DELETE" });
		const after = await json<{ stringout: Stringout }>(`/api/stringouts/${stringout.id}`);
		expect(after.stringout.items?.map((i) => [i.position, i.selectId])).toEqual([
			[0, b.id],
			[1, a.id],
		]);

		const dryDelete = await json<ContainerDeleteResult>(`/api/stringouts/${stringout.id}?dryRun=true`, {
			method: "DELETE",
		});
		expect(dryDelete).toMatchObject({ dryRun: true, removesItems: 2 });
		await json(`/api/stringouts/${stringout.id}`, { method: "DELETE" });
		expect((await call(`/api/stringouts/${stringout.id}`)).status).toBe(404);
		expect((await json<{ select: Select }>(`/api/selects/${a.id}`)).select.id).toBe(a.id);

		const types = await eventTypes();
		expect(types).toContain("stringout.created");
		expect(types.filter((t) => t === "stringout.updated").length).toBeGreaterThanOrEqual(5);
		expect(types).toContain("stringout.deleted");
		const db = getDb(env);
		const created = await db.select().from(events).where(eq(events.type, "stringout.created")).get();
		expect(JSON.stringify(created?.data)).not.toContain('"items"');
	});

	it("counts items whose video was deleted as missing", async () => {
		const w = await world();
		const a = await mark({ videoId: w.rawA, start: 1, end: 3 });
		const b = await mark({ videoId: w.elsewhere, start: 1, end: 2 });
		const { stringout } = await json<{ stringout: Stringout }>(
			"/api/stringouts",
			{ method: "POST", body: { name: "S", items: [{ selectId: a.id }, { selectId: b.id }] } },
			201,
		);
		await json(`/api/videos/${w.elsewhere}`, { method: "DELETE" });
		const after = await json<{ stringout: Stringout }>(`/api/stringouts/${stringout.id}`);
		expect(after.stringout).toMatchObject({ itemCount: 2, missingItemCount: 1, hiddenItemCount: 0 });
		expect(after.stringout.items?.map((i) => i.selectId)).toEqual([a.id]);
	});
});

describe("collections", () => {
	it("manual: create, add, remove, list videos in order, delete", async () => {
		const w = await world();
		const { collection } = await json<{ collection: Collection }>(
			"/api/collections",
			{
				method: "POST",
				body: { kind: "manual", name: "Hero takes", folderId: w.root, videoIds: [w.rawB, w.rawA] },
			},
			201,
		);
		expect(collection).toMatchObject({
			kind: "manual",
			videoIds: [w.rawB, w.rawA],
			videoCount: 2,
			filter: null,
		});

		const edited = await json<{ collection: Collection }>(`/api/collections/${collection.id}/videos`, {
			method: "POST",
			body: { add: [w.cut, w.rawA], remove: [w.rawB] },
		});
		expect(edited.collection.videoIds).toEqual([w.rawA, w.cut]);
		expect(edited.collection.etag).not.toBe(collection.etag);

		const page1 = await json<ListResponse<Video>>(`/api/collections/${collection.id}/videos?limit=1`);
		expect(page1.data.map((v) => v.id)).toEqual([w.rawA]);
		const page2 = await json<ListResponse<Video>>(
			`/api/collections/${collection.id}/videos?limit=1&cursor=${page1.nextCursor}`,
		);
		expect(page2.data.map((v) => v.id)).toEqual([w.cut]);
		expect(page2.nextCursor).toBeNull();

		expect(
			(
				await call(`/api/collections/${collection.id}/videos`, {
					method: "POST",
					body: { add: ["v_missing"] },
				})
			).status,
		).toBe(404);
		expect(
			(
				await call(`/api/collections/${collection.id}`, {
					method: "PATCH",
					body: { filter: { kind: "raw" } },
				})
			).status,
		).toBe(400);
		const stale = await call(`/api/collections/${collection.id}`, {
			method: "PATCH",
			body: { name: "x" },
			headers: { "If-Match": collection.etag },
		});
		expect(stale.status).toBe(412);

		const dry = await json<ContainerDeleteResult>(`/api/collections/${collection.id}?dryRun=true`, {
			method: "DELETE",
		});
		expect(dry).toMatchObject({ dryRun: true, removesItems: 2 });
		await json(`/api/collections/${collection.id}`, { method: "DELETE" });
		expect((await call(`/api/collections/${collection.id}`)).status).toBe(404);
		const types = await eventTypes();
		expect(types).toEqual(
			expect.arrayContaining(["collection.created", "collection.updated", "collection.deleted"]),
		);
	});

	it("smart: validates the filter against GET /videos and evaluates it live", async () => {
		const w = await world();
		const bad = async (filter: Record<string, unknown>, fragment: string) => {
			const res = await call("/api/collections", {
				method: "POST",
				body: { kind: "smart", name: "x", filter },
			});
			const text = await res.text();
			expect(res.status, text).toBe(400);
			expect(text).toContain(fragment);
		};
		await bad({ knd: "raw" }, "no parameter");
		await bad({ limit: 5 }, "paging");
		await bad({ kind: "footage" }, "footage");
		await bad({ sort: "random" }, "filter.sort");

		const { collection } = await json<{ collection: Collection }>(
			"/api/collections",
			{
				method: "POST",
				body: { kind: "smart", name: "Day 1 raw", filter: { ancestor: w.root, kind: "raw", sort: "title" } },
			},
			201,
		);
		expect(collection).toMatchObject({ kind: "smart", videoIds: null, videoCount: null });
		const ids = async () =>
			(await json<ListResponse<Video>>(`/api/collections/${collection.id}/videos`)).data.map((v) => v.id);
		expect(await ids()).toEqual([w.rawA, w.rawB]);
		const later = await seedVideo(w.day1, { kind: "raw", title: "A000_first" });
		expect(await ids()).toEqual([later, w.rawA, w.rawB]);

		const paged = await json<ListResponse<Video>>(`/api/collections/${collection.id}/videos?limit=2`);
		expect(paged.data).toHaveLength(2);
		const rest = await json<ListResponse<Video>>(
			`/api/collections/${collection.id}/videos?limit=2&cursor=${paged.nextCursor}`,
		);
		expect(rest.data.map((v) => v.id)).toEqual([w.rawB]);

		const changed = await json<{ collection: Collection }>(`/api/collections/${collection.id}`, {
			method: "PATCH",
			body: { filter: { kind: "cut" } },
			headers: { "If-Match": collection.etag },
		});
		expect(changed.collection.filter).toEqual({ kind: "cut" });
		expect(await ids()).toEqual([w.cut]);
		expect(
			(await call(`/api/collections/${collection.id}/videos`, { method: "POST", body: { add: [w.rawA] } }))
				.status,
		).toBe(400);

		const list = await json<ListResponse<Collection>>("/api/collections?kind=smart");
		expect(list.data.map((c) => c.id)).toEqual([collection.id]);
		expect((await json<ListResponse<Collection>>("/api/collections?kind=manual")).data).toHaveLength(0);
	});

	it("files containers in folders and filters lists by folder", async () => {
		const w = await world();
		const sub = await createFolder("Sub");
		const make = (folderId: string | null, name: string) =>
			json<{ collection: Collection }>(
				"/api/collections",
				{ method: "POST", body: { kind: "manual", name, folderId } },
				201,
			);
		const top = await make(null, "Top");
		const inRoot = await make(w.root, "In root");
		const inDay1 = await make(w.day1, "In day 1");
		await make(sub.id, "In sub");
		const ids = async (q: string) =>
			(await json<ListResponse<Collection>>(`/api/collections?${q}`)).data.map((c) => c.id);
		expect(await ids(`folder=${w.root}`)).toEqual([inRoot.collection.id]);
		expect((await ids(`ancestor=${w.root}`)).sort()).toEqual(
			[inRoot.collection.id, inDay1.collection.id].sort(),
		);
		expect((await ids("sort=name")).length).toBe(4);
		expect(top.collection.folderId).toBeNull();
	});
});
