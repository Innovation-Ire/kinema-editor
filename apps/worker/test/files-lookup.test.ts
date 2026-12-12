// GET /api/files?sha256=…: the team-wide checksum lookup card offload uses to
// skip clips Kinema already has. Visibility follows every other team-wide
// list (team, key folders), validation is the registry's query schema, and
// the lookup is one D1 request after authentication.
import { env } from "cloudflare:test";
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { FileMatch, ListResponse } from "#shared/contract.ts";
import { getDb } from "../db/client.ts";
import { projects, teams, videoFiles } from "../db/schema.ts";
import { MEMBER, resetTables, seedFolder, seedVideo, setup } from "./api-helpers.ts";
import { mediaApi, seedKey, withKey } from "./media-fixtures.ts";

beforeEach(resetTables);

const api = mediaApi();
const hex = (ch: string) => ch.repeat(64);
const SHA_A = hex("a");
const SHA_B = hex("b");
const SHA_C = hex("c");
const SHA_OTHER_TEAM = hex("d");
const SHA_NONE = hex("e");

async function setFile(
	videoId: string,
	role: "source" | "proxy",
	sha256: string,
	status: "ready" | "uploading" | "failed" = "ready",
) {
	await getDb(env)
		.update(videoFiles)
		.set({ sha256, status })
		.where(and(eq(videoFiles.videoId, videoId), eq(videoFiles.role, role)));
}

/**
 * The key's folder "Shoot" (with a subfolder) and "Other" outside it, plus a
 * second team's folder. Clip A is in Shoot (source, and again as the proxy of
 * a second video in its subfolder); B is in Other; C is still uploading in
 * Shoot; the other team's clip has its own hash and also A's.
 */
async function world() {
	const { team } = await setup();
	const shoot = await seedFolder(team.id, "Shoot");
	const shootDay2 = await seedFolder(team.id, "Day 2", shoot);
	const other = await seedFolder(team.id, "Other");
	const clipA = await seedVideo(shoot, { kind: "raw" });
	const copyA = await seedVideo(shootDay2, { kind: "raw" });
	const clipB = await seedVideo(other, { kind: "raw" });
	const clipC = await seedVideo(shoot, { kind: "raw", status: "uploading" });
	await setFile(clipA, "source", SHA_A);
	await setFile(copyA, "proxy", SHA_A);
	await setFile(clipB, "source", SHA_B);
	await setFile(clipC, "source", SHA_C, "uploading");

	const db = getDb(env);
	const now = Date.now();
	await db
		.insert(teams)
		.values({ id: "team_other", name: "Other team", slug: "other-team", createdAt: now + 1 });
	await db.insert(projects).values({
		id: "f_other_team",
		teamId: "team_other",
		parentId: null,
		name: "Theirs",
		description: null,
		createdAt: now,
		updatedAt: now,
	});
	const theirs = await seedVideo("f_other_team", { kind: "raw" });
	const theirsToo = await seedVideo("f_other_team", { kind: "raw" });
	await setFile(theirs, "source", SHA_OTHER_TEAM);
	await setFile(theirsToo, "source", SHA_A);
	return { shoot, shootDay2, other, clipA, copyA, clipB, clipC, theirs, theirsToo };
}

const lookup = (query: string, options = {}) =>
	api.json<ListResponse<FileMatch>>(`/api/files?${query}`, options);

function trips(res: Response): number {
	const d1 = /d1;dur=[\d.]+;desc="\d+ queries, (\d+) trips?[,"]/.exec(res.headers.get("server-timing") ?? "");
	return d1 ? Number(d1[1]) : 0;
}

describe("GET /files?sha256=", () => {
	it("finds every visible file with those hashes, sorted, with its video, folder, role and status", async () => {
		const w = await world();
		const res = await lookup(`sha256=${SHA_C},${SHA_A},${SHA_B}`);
		const byVideo = [w.clipA, w.copyA].sort();
		expect(res).toEqual({
			data: [
				...byVideo.map((videoId) => ({
					sha256: SHA_A,
					videoId,
					folderId: videoId === w.clipA ? w.shoot : w.shootDay2,
					role: videoId === w.clipA ? "source" : "proxy",
					status: "ready",
				})),
				{ sha256: SHA_B, videoId: w.clipB, folderId: w.other, role: "source", status: "ready" },
				{ sha256: SHA_C, videoId: w.clipC, folderId: w.shoot, role: "source", status: "uploading" },
			],
			nextCursor: null,
		});
	});

	it("filters by role", async () => {
		const w = await world();
		const res = await lookup(`sha256=${SHA_A}&role=source`);
		expect(res.data.map((m) => [m.videoId, m.role])).toEqual([[w.clipA, "source"]]);
		const proxies = await lookup(`sha256=${SHA_A},${SHA_B}&role=proxy`);
		expect(proxies.data.map((m) => [m.videoId, m.role])).toEqual([[w.copyA, "proxy"]]);
	});

	it("returns an empty list when nothing matches", async () => {
		await world();
		expect(await lookup(`sha256=${SHA_NONE}`)).toEqual({ data: [], nextCursor: null });
	});

	it("leaves out a file whose re-hash found other bytes", async () => {
		const w = await world();
		const db = getDb(env);
		const verified = (result: "match" | "mismatch") =>
			db
				.update(videoFiles)
				.set({ sha256VerifyResult: result, sha256Actual: result === "match" ? SHA_A : SHA_NONE })
				.where(and(eq(videoFiles.videoId, w.clipA), eq(videoFiles.role, "source")));
		await verified("mismatch");
		expect((await lookup(`sha256=${SHA_A}`)).data.map((m) => m.videoId)).toEqual([w.copyA]);
		await verified("match");
		expect((await lookup(`sha256=${SHA_A}`)).data.map((m) => m.videoId).sort()).toEqual(
			[w.clipA, w.copyA].sort(),
		);
	});

	it("never shows another team's files", async () => {
		const w = await world();
		expect(await lookup(`sha256=${SHA_OTHER_TEAM}`)).toEqual({ data: [], nextCursor: null });
		const shared = await lookup(`sha256=${SHA_A}`);
		expect(shared.data.map((m) => m.videoId)).not.toContain(w.theirsToo);
		expect(shared.data).toHaveLength(2);
	});

	it("limits a folder-limited key to its folders and their subfolders", async () => {
		const w = await world();
		const token = await seedKey(MEMBER, ["videos:read"], { folderIds: [w.shoot] });
		const res = await lookup(`sha256=${SHA_A},${SHA_B},${SHA_C}`, withKey(token));
		expect(res.data.map((m) => m.videoId).sort()).toEqual([w.clipA, w.copyA, w.clipC].sort());
		expect(JSON.stringify(res)).not.toContain(w.other);

		const outside = await seedKey(MEMBER, ["videos:read"], { folderIds: [w.other] });
		const theirs = await lookup(`sha256=${SHA_A},${SHA_B},${SHA_C}`, withKey(outside));
		expect(theirs.data.map((m) => m.videoId)).toEqual([w.clipB]);
	});

	it("needs videos:read", async () => {
		await world();
		const token = await seedKey(MEMBER, ["comments:read"]);
		const res = await api.call(`/api/files?sha256=${SHA_A}`, withKey(token));
		expect(res.status).toBe(403);
		expect(((await res.json()) as { error: { code: string } }).error.code).toBe("insufficient_scope");
	});

	it("pages like every list", async () => {
		await world();
		const first = await lookup(`sha256=${SHA_A},${SHA_B},${SHA_C}&limit=2`);
		expect(first.data).toHaveLength(2);
		expect(first.nextCursor).toEqual(expect.any(String));
		const second = await lookup(
			`sha256=${SHA_A},${SHA_B},${SHA_C}&limit=2&cursor=${encodeURIComponent(first.nextCursor ?? "")}`,
		);
		expect(second.data.map((m) => m.sha256)).toEqual([SHA_B, SHA_C]);
		expect(second.nextCursor).toBeNull();
	});

	it.each([
		["no sha256", ""],
		["an empty sha256", "sha256="],
		["uppercase hex", `sha256=${"A".repeat(64)}`],
		["too short", `sha256=${"a".repeat(63)}`],
		["not hex", `sha256=${"g".repeat(64)}`],
		["an empty entry", `sha256=${SHA_A},,${SHA_B}`],
		["spaces", `sha256=${SHA_A},%20${SHA_B}`],
		[
			"51 hashes",
			`sha256=${Array.from({ length: 51 }, (_, i) => i.toString(16).padStart(64, "0")).join(",")}`,
		],
		["an unknown role", `sha256=${SHA_A}&role=master`],
		["a bad cursor", `sha256=${SHA_A}&cursor=nope`],
	])("refuses %s with 400", async (_what, query) => {
		await setup();
		const res = await api.call(`/api/files?${query}`);
		const body = (await res.json()) as { error: { code: string; message: string } };
		expect(res.status, JSON.stringify(body)).toBe(400);
		expect(["invalid_query", "invalid_cursor"]).toContain(body.error.code);
	});

	it("accepts 50 hashes", async () => {
		await setup();
		const fifty = Array.from({ length: 50 }, (_, i) => i.toString(16).padStart(64, "0")).join(",");
		expect(await lookup(`sha256=${fifty}`)).toEqual({ data: [], nextCursor: null });
	});

	it("is one D1 round trip with authentication, two for a folder-limited key", async () => {
		const w = await world();
		const query = `/api/files?role=source&sha256=${SHA_A},${SHA_B},${SHA_C}`;
		const open = await seedKey(MEMBER, ["videos:read"]);
		const limited = await seedKey(MEMBER, ["videos:read"], { folderIds: [w.shoot] });
		// A key's first use writes lastRequest in the background (a trip off the
		// critical path); later uses within the minute write nothing.
		for (const token of [open, limited]) await api.call("/api/whoami", withKey(token));
		// An unconstrained key: the key, its user, the team and the lookup in one
		// batch (apps/worker/api/prefetch.ts). A limited key: the key, then the lookup.
		for (const [token, expected] of [
			[open, 1],
			[limited, 2],
		] as const) {
			const res = await api.call(query, withKey(token));
			expect(res.status).toBe(200);
			expect(trips(res)).toBe(expected);
		}
	});
});
