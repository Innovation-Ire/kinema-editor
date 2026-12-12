// Links between cuts and raw clips: GET/PUT /videos/:id/links and
// POST/DELETE /videos/:id/links/:otherId, their rules (cut <-> raw, same
// team, not itself), events, and what folder-limited API keys may see and change.
import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { ApiKeySecretResponse } from "#shared/api.ts";
import type { ListResponse, Video } from "#shared/contract.ts";
import { getDb } from "../db/client.ts";
import { events, teams, videoLinks } from "../db/schema.ts";
import { call, json, resetTables, seedFolder, seedVideo, setup, VIEWER } from "./api-helpers.ts";

beforeEach(resetTables);

const db = () => getDb(env);

async function eventsOf(type: string) {
	return db().select().from(events).where(eq(events.type, type)).orderBy(events.id);
}

async function errorCode(res: Response): Promise<string> {
	return ((await res.json()) as { error: { code: string } }).error.code;
}

const ids = (page: { data: { id: string }[] }) => page.data.map((v) => v.id);

function put(videoId: string, videoIds: string[], headers?: Record<string, string>) {
	return call(`/api/videos/${videoId}/links`, { method: "PUT", body: { videoIds }, headers });
}

async function links(
	videoId: string,
	query = "",
	headers?: Record<string, string>,
): Promise<ListResponse<Video>> {
	return json<ListResponse<Video>>(`/api/videos/${videoId}/links${query}`, { headers });
}

async function seedPair() {
	const { team } = await setup();
	const folder = await seedFolder(team.id, "F");
	const cut = await seedVideo(folder, { title: "Cut" });
	const cut2 = await seedVideo(folder, { title: "Cut 2", createdAt: Date.now() + 1000 });
	const rawA = await seedVideo(folder, { kind: "raw", title: "A" });
	const rawB = await seedVideo(folder, { kind: "raw", title: "B" });
	const rawC = await seedVideo(folder, { kind: "raw", title: "C" });
	return { team, folder, cut, cut2, rawA, rawB, rawC };
}

describe("PUT /videos/:videoId/links", () => {
	it("replaces a cut's raw clips, in both directions, and emits video.updated", async () => {
		const s = await seedPair();
		const res = await put(s.cut, [s.rawB, s.rawA, s.rawA]);
		expect(res.status).toBe(200);
		const body = (await res.json()) as ListResponse<Video>;
		expect(ids(body)).toEqual([s.rawA, s.rawB]);
		expect(body.nextCursor).toBeNull();
		expect(ids(await links(s.rawA))).toEqual([s.cut]);
		const [event] = await eventsOf("video.updated");
		expect(event).toMatchObject({ videoId: s.cut });
		expect(event?.data).toMatchObject({ video: { id: s.cut }, previous: { linkIds: [] } });
		expect((event?.data as { linkIds: string[] }).linkIds.sort()).toEqual([s.rawA, s.rawB].sort());

		// From the raw side: the cuts using it.
		const fromRaw = await json<ListResponse<Video>>(`/api/videos/${s.rawC}/links`, {
			method: "PUT",
			body: { videoIds: [s.cut, s.cut2] },
		});
		expect(ids(fromRaw)).toEqual([s.cut2, s.cut]);
		expect(ids(await links(s.cut))).toEqual([s.rawA, s.rawB, s.rawC]);

		// Replacing with the same list changes nothing.
		await put(s.cut, [s.rawA, s.rawB, s.rawC]);
		expect(await eventsOf("video.updated")).toHaveLength(2);
		// An empty list clears them.
		expect(ids((await (await put(s.cut, [])).json()) as ListResponse<Video>)).toEqual([]);
		expect(await db().select().from(videoLinks).where(eq(videoLinks.cutId, s.cut))).toHaveLength(0);
		const last = (await eventsOf("video.updated")).at(-1);
		expect((last?.data as { previous: { linkIds: string[] } }).previous.linkIds.sort()).toEqual(
			[s.rawA, s.rawB, s.rawC].sort(),
		);
	});

	it("only joins a cut and a raw clip in the same team", async () => {
		const s = await seedPair();
		const cases: [string, string[]][] = [
			[s.cut, [s.cut2]],
			[s.rawA, [s.rawB]],
			[s.cut, [s.cut]],
			[s.cut, [s.rawA, "nope"]],
		];
		for (const [videoId, others] of cases) {
			const res = await put(videoId, others);
			expect(res.status, JSON.stringify(others)).toBe(400);
			expect(await errorCode(res)).toBe("invalid_link");
		}
		await db().insert(teams).values({ id: "t_other", name: "Other", slug: "other", createdAt: 1 });
		const elsewhere = await seedFolder("t_other", "Elsewhere");
		const foreign = await seedVideo(elsewhere, { kind: "raw" });
		const res = await put(s.cut, [s.rawA, foreign]);
		expect(res.status).toBe(400);
		expect(await errorCode(res)).toBe("invalid_link");
		expect(await db().select().from(videoLinks)).toHaveLength(0);
		expect((await put(s.cut, [s.rawA])).status).toBe(200);
		const viewer = await call(`/api/videos/${s.cut}/links`, {
			as: VIEWER,
			method: "PUT",
			body: { videoIds: [] },
		});
		expect(viewer.status).toBe(403);
		expect((await put("nope", [])).status).toBe(404);
	});
});

describe("POST and DELETE /videos/:videoId/links/:otherId", () => {
	it("adds and removes one link, emitting only when something changed", async () => {
		const s = await seedPair();
		const added = await json<ListResponse<Video>>(`/api/videos/${s.cut}/links/${s.rawA}`, { method: "POST" });
		expect(ids(added)).toEqual([s.rawA]);
		// From the raw side, the same pair.
		const again = await json<ListResponse<Video>>(`/api/videos/${s.rawA}/links/${s.cut}`, { method: "POST" });
		expect(ids(again)).toEqual([s.cut]);
		expect(await eventsOf("video.updated")).toHaveLength(1);
		await json(`/api/videos/${s.rawB}/links/${s.cut}`, { method: "POST" });
		expect(ids(await links(s.cut))).toEqual([s.rawA, s.rawB]);
		expect(await eventsOf("video.updated")).toHaveLength(2);

		const removed = await json<ListResponse<Video>>(`/api/videos/${s.cut}/links/${s.rawA}`, {
			method: "DELETE",
		});
		expect(ids(removed)).toEqual([s.rawB]);
		const events = await eventsOf("video.updated");
		expect(events).toHaveLength(3);
		expect(events.at(-1)?.data).toMatchObject({ linkIds: [s.rawB] });
		await json(`/api/videos/${s.cut}/links/${s.rawA}`, { method: "DELETE" });
		expect(await eventsOf("video.updated")).toHaveLength(3);
	});

	it("applies the same rules and 404s unknown videos", async () => {
		const s = await seedPair();
		const wrong = await call(`/api/videos/${s.cut}/links/${s.cut2}`, { method: "POST" });
		expect(wrong.status).toBe(400);
		expect(await errorCode(wrong)).toBe("invalid_link");
		const self = await call(`/api/videos/${s.rawA}/links/${s.rawA}`, { method: "POST" });
		expect(self.status).toBe(400);
		expect((await call(`/api/videos/${s.cut}/links/nope`, { method: "POST" })).status).toBe(404);
		expect((await call(`/api/videos/${s.cut}/links/nope`, { method: "DELETE" })).status).toBe(404);
		expect((await call(`/api/videos/${s.cut}/links/${s.rawA}`, { as: VIEWER, method: "POST" })).status).toBe(
			403,
		);
	});
});

describe("GET /videos/:videoId/links", () => {
	it("pages through links in order", async () => {
		const s = await seedPair();
		await put(s.cut, [s.rawC, s.rawA, s.rawB]);
		const first = await links(s.cut, "?limit=2");
		expect(ids(first)).toEqual([s.rawA, s.rawB]);
		expect(first.nextCursor).toEqual(expect.any(String));
		const second = await links(s.cut, `?limit=2&cursor=${first.nextCursor}`);
		expect(ids(second)).toEqual([s.rawC]);
		expect(second.nextCursor).toBeNull();
		expect(ids(await links(s.rawA))).toEqual([s.cut]);
		expect((await call("/api/videos/nope/links")).status).toBe(404);
	});
});

describe("folder-limited API keys", () => {
	async function seedSplit() {
		const s = await seedPair();
		const secret = await seedFolder(s.team.id, "Secret");
		const hiddenRaw = await seedVideo(secret, { kind: "raw", title: "Hidden" });
		const hiddenCut = await seedVideo(secret, { title: "Hidden cut" });
		await db()
			.insert(videoLinks)
			.values([
				{ cutId: s.cut, rawId: s.rawA, createdAt: 1 },
				{ cutId: s.cut, rawId: hiddenRaw, createdAt: 1 },
			]);
		const res = await call("/api/keys", {
			method: "POST",
			body: { name: "agent", preset: "full", constraints: { folderIds: [s.folder] } },
		});
		const key = ((await res.json()) as ApiKeySecretResponse).secret;
		return { ...s, secret, hiddenRaw, hiddenCut, h: { authorization: `Bearer ${key}` } };
	}

	it("lists only visible links and keeps hidden ones on replace", async () => {
		const s = await seedSplit();
		expect(ids(await links(s.cut, "", s.h))).toEqual([s.rawA]);
		const res = await put(s.cut, [s.rawB], s.h);
		expect(res.status).toBe(200);
		expect(ids((await res.json()) as ListResponse<Video>)).toEqual([s.rawB]);
		// The link the key couldn't see is still there.
		expect(ids(await links(s.cut))).toEqual([s.rawB, s.hiddenRaw]);
	});

	it("refuses links to videos outside the key", async () => {
		const s = await seedSplit();
		const res = await put(s.cut, [s.rawA, s.hiddenRaw], s.h);
		expect(res.status).toBe(403);
		expect(await errorCode(res)).toBe("outside_key_constraints");
		const add = await call(`/api/videos/${s.rawB}/links/${s.hiddenCut}`, { method: "POST", headers: s.h });
		expect(add.status).toBe(404);
		const list = await call(`/api/videos/${s.hiddenCut}/links`, { headers: s.h });
		expect(list.status).toBe(404);
	});
});
