// GET /search: folders, videos, comments and transcripts in one paged list,
// with filters, scope-gated types and API-key visibility.
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Scope } from "#shared/api.ts";
import type { ListResponse, SearchHit, VideoKind } from "#shared/contract.ts";
import { getDb } from "../db/client.ts";
import { comments, projects, transcriptSegments } from "../db/schema.ts";
import {
	ADMIN,
	call,
	json,
	MEMBER,
	resetTables,
	seedApiKey,
	seedFolder,
	seedVideo,
	setup,
	userId,
	VIEWER,
} from "./api-helpers.ts";

beforeEach(resetTables);

const db = () => getDb(env);

async function seedKey(
	email: string,
	options: { scopes?: readonly Scope[]; folderIds?: string[]; videoKinds?: VideoKind[] } = {},
): Promise<{ headers: Record<string, string> }> {
	return { headers: { authorization: `Bearer ${(await seedApiKey(email, options)).token}` } };
}

async function errorCode(res: Response): Promise<string> {
	return ((await res.json()) as { error: { code: string } }).error.code;
}

let commentTime = Date.now();
async function seedComment(videoId: string, text: string, timestampSeconds = 1) {
	const id = crypto.randomUUID();
	commentTime += 10;
	await db()
		.insert(comments)
		.values({
			id,
			videoId,
			authorId: await userId(ADMIN),
			text,
			timestampSeconds,
			createdAt: commentTime,
			updatedAt: commentTime,
		});
	return id;
}

async function seedTranscript(videoId: string, cues: [number, string][]) {
	await db()
		.insert(transcriptSegments)
		.values(
			cues.map(([start, text], idx) => ({
				videoId,
				assetId: "asset",
				idx,
				startSeconds: start,
				endSeconds: start + 2,
				text,
			})),
		);
}

const search = (query: string, options: Parameters<typeof json>[1] = {}) =>
	json<ListResponse<SearchHit>>(`/api/search?${query}`, options);
const brief = (hits: SearchHit[]) => hits.map((h) => `${h.type}:${h.title}`);

async function world() {
	const { team } = await setup();
	const shoots = await seedFolder(team.id, "Shoots");
	const carousel = await seedFolder(team.id, "Carousel day", shoots);
	const other = await seedFolder(team.id, "Other");
	await db().update(projects).set({ description: "Footage of the carousel ride" }).run();
	const v1 = await seedVideo(carousel, { title: "Carousel grade", createdAt: Date.now() - 5000 });
	const v2 = await seedVideo(carousel, { title: "carousel GRADE v2", stackId: v1, versionNumber: 2 });
	const raw = await seedVideo(shoots, { kind: "raw", title: "C0143" });
	const elsewhere = await seedVideo(other, { title: "Unrelated" });
	const note = await seedComment(v2, "The carousel spins too fast here, slow it down please", 12.5);
	await seedComment(elsewhere, "Nothing to see");
	await seedTranscript(raw, [
		[0, "rolling"],
		[3.5, "and the CAROUSEL starts"],
	]);
	await seedTranscript(v1, [[7, "old carousel take"]]);
	return { team, shoots, carousel, other, v1, v2, raw, elsewhere, note };
}

describe("GET /search", () => {
	it("finds folders, videos, comments and transcripts, grouped in that order, with paths", async () => {
		const w = await world();
		const res = await search("q=CAROUSEL", { as: VIEWER });
		expect(res.nextCursor).toBeNull();
		// Descriptions match too ("Footage of the carousel ride" is on every folder).
		expect(brief(res.data)).toEqual([
			"folder:Carousel day",
			"folder:Other",
			"folder:Shoots",
			"video:carousel GRADE v2",
			"comment:carousel GRADE v2",
			"transcript:C0143",
		]);
		const [carouselFolder, other] = res.data;
		expect(carouselFolder).toMatchObject({
			id: w.carousel,
			snippet: null,
			t: null,
			path: [
				{ id: w.shoots, name: "Shoots" },
				{ id: w.carousel, name: "Carousel day" },
			],
			folder: { id: w.carousel, parentId: w.shoots },
		});
		expect(other?.snippet).toBe("Footage of the carousel ride");

		const video = res.data[3];
		expect(video).toMatchObject({
			id: w.v2,
			video: { id: w.v2, versionNumber: 2, unresolvedCommentCount: 1 },
		});
		expect(video?.path.map((p) => p.name)).toEqual(["Shoots", "Carousel day"]);

		const comment = res.data[4];
		expect(comment).toMatchObject({
			id: w.note,
			t: 12.5,
			snippet: "The carousel spins too fast here, slow it down please",
			comment: { id: w.note, videoId: w.v2, folderId: w.carousel },
			video: { id: w.v2 },
		});

		const transcript = res.data[5];
		expect(transcript).toMatchObject({
			id: w.raw,
			t: 3.5,
			snippet: "and the CAROUSEL starts",
			video: { id: w.raw },
		});
		expect(transcript?.path.map((p) => p.name)).toEqual(["Shoots"]);
	});

	it("view=compact returns the same hits without objects, with the containing folder, kind and videoId", async () => {
		const w = await world();
		const full = await search("q=CAROUSEL", { as: VIEWER });
		const compact = await search("q=CAROUSEL&view=compact", { as: VIEWER });
		expect(brief(compact.data)).toEqual(brief(full.data));
		for (const hit of compact.data) {
			expect(hit.folder).toBeUndefined();
			expect(hit.video).toBeUndefined();
			expect(hit.comment).toBeUndefined();
			expect(hit.path).toHaveLength(1);
		}
		expect(compact.data[0]).toMatchObject({
			id: w.carousel,
			path: [{ id: w.carousel, name: "Carousel day" }],
		});
		expect(compact.data[3]).toEqual({
			type: "video",
			id: w.v2,
			title: "carousel GRADE v2",
			snippet: null,
			t: null,
			path: [{ id: w.carousel, name: "Carousel day" }],
			kind: "cut",
		});
		expect(compact.data[4]).toMatchObject({ id: w.note, t: 12.5, kind: "cut", videoId: w.v2 });
		expect(compact.data[5]).toMatchObject({ id: w.raw, kind: "raw", videoId: w.raw });
		expect(JSON.stringify(compact).length).toBeLessThan(JSON.stringify(full).length / 2);
	});

	it("searches older versions with latestOnly=false, and trims long snippets", async () => {
		const w = await world();
		const all = await search("q=carousel&types=videos,transcripts&latestOnly=false");
		expect(all.data.map((h) => `${h.type}:${h.id}`).sort()).toEqual(
			[`video:${w.v1}`, `video:${w.v2}`, `transcript:${w.raw}`, `transcript:${w.v1}`].sort(),
		);
		const long = `${"a".repeat(100)} needle ${"b".repeat(100)}`;
		await seedComment(w.v2, long);
		const [hit] = (await search("q=needle&types=comments")).data;
		expect(hit?.snippet).toBe(`…${"a".repeat(59)} needle ${"b".repeat(59)}…`);
	});

	it("filters by type, folder, ancestor and kind", async () => {
		const w = await world();
		expect(brief((await search("q=carousel&types=folders")).data)).toEqual([
			"folder:Carousel day",
			"folder:Other",
			"folder:Shoots",
		]);
		expect(brief((await search(`q=carousel&folder=${w.carousel}`)).data)).toEqual([
			"video:carousel GRADE v2",
			"comment:carousel GRADE v2",
		]);
		// ancestor includes the folder itself.
		expect(brief((await search(`q=carousel&ancestor=${w.shoots}`)).data)).toEqual([
			"folder:Carousel day",
			"folder:Shoots",
			"video:carousel GRADE v2",
			"comment:carousel GRADE v2",
			"transcript:C0143",
		]);
		expect(brief((await search("q=carousel&kind=raw&types=videos,comments,transcripts")).data)).toEqual([
			"transcript:C0143",
		]);
		expect(await errorCode(await call("/api/search?q=x&types=selects"))).toBe("invalid_query");
		expect(await errorCode(await call("/api/search?q=x&kind=b-roll"))).toBe("invalid_query");
	});

	it("validates q and takes LIKE wildcards literally", async () => {
		await world();
		expect((await call("/api/search")).status).toBe(400);
		expect((await call("/api/search?q=%20%20")).status).toBe(400);
		expect((await call(`/api/search?q=${"x".repeat(201)}`)).status).toBe(400);
		expect((await search("q=%25")).data).toEqual([]);
		expect((await search("q=_")).data).toEqual([]);
		expect(brief((await search("q=c0143")).data)).toEqual(["video:C0143"]);
	});

	it("pages across types without losing or repeating hits, and never ends on an empty page", async () => {
		await world();
		const full = (await search("q=carousel&limit=200")).data;
		expect(full).toHaveLength(6);
		for (const limit of [1, 2, 3, 6]) {
			const seen: SearchHit[] = [];
			let cursor: string | null = null;
			do {
				const page: ListResponse<SearchHit> = await search(
					`q=carousel&limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`,
				);
				expect(page.data.length).toBeGreaterThan(0);
				seen.push(...page.data);
				cursor = page.nextCursor;
			} while (cursor);
			expect(seen).toEqual(full);
		}
		expect(await errorCode(await call("/api/search?q=carousel&cursor=garbage!"))).toBe("invalid_cursor");
		// A cursor from a search over other types doesn't fit this one.
		const page = await search("q=carousel&limit=1&types=videos,comments");
		const mismatched = await call(`/api/search?q=carousel&types=folders&cursor=${page.nextCursor}`);
		expect(await errorCode(mismatched)).toBe("invalid_cursor");
	});

	it("searches only the types the key's scopes allow, and refuses asking for others", async () => {
		await world();
		const foldersOnly = await seedKey(MEMBER, { scopes: ["folders:read"] });
		expect(new Set((await search("q=carousel", foldersOnly)).data.map((h) => h.type))).toEqual(
			new Set(["folder"]),
		);
		const refused = await call("/api/search?q=carousel&types=folders,comments", foldersOnly);
		expect(refused.status).toBe(403);
		expect(await errorCode(refused)).toBe("insufficient_scope");
		const transcripts = await call("/api/search?q=carousel&types=transcripts", foldersOnly);
		expect(await errorCode(transcripts)).toBe("insufficient_scope");

		const withVideos = await seedKey(MEMBER, { scopes: ["folders:read", "videos:read"] });
		expect(new Set((await search("q=carousel", withVideos)).data.map((h) => h.type))).toEqual(
			new Set(["folder", "video"]),
		);
		const noFolders = await seedKey(MEMBER, { scopes: ["videos:read"] });
		expect(await errorCode(await call("/api/search?q=carousel", noFolders))).toBe("insufficient_scope");
	});

	it("never shows a folder-limited key anything outside its folders", async () => {
		const w = await world();
		const key = await seedKey(MEMBER, { folderIds: [w.carousel] });
		const res = await search("q=carousel", key);
		expect(brief(res.data)).toEqual([
			"folder:Carousel day",
			"video:carousel GRADE v2",
			"comment:carousel GRADE v2",
		]);
		// Paths start at the key's folder: "Shoots" is never named.
		for (const hit of res.data) expect(hit.path[0]).toEqual({ id: w.carousel, name: "Carousel day" });
		expect((await search(`q=carousel&ancestor=${w.shoots}`, key)).data).toEqual([]);
		expect((await search(`q=carousel&folder=${w.other}`, key)).data).toEqual([]);
		expect((await search("q=unrelated", key)).data).toEqual([]);
		expect((await search("q=nothing", key)).data).toEqual([]);

		const rawOnly = await seedKey(MEMBER, { videoKinds: ["raw"] });
		expect(brief((await search("q=c&types=videos,comments,transcripts", rawOnly)).data)).toEqual([
			"video:C0143",
			"transcript:C0143",
		]);
	});
});
