// End to end, like kinema.test.ts: selects, stringouts, collections, media
// search, shots, the index, clips, timelines, inbox, reactions, seen-by,
// storage and verify, against the in-process fake server.

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT } from "./lib/errors.ts";
import { fakeServer } from "./test/fake-server.ts";

const CLI = join(import.meta.dir, "kinema.ts");
const KEY = "knm_abc123_s3cret";
const fake = fakeServer({ apiKey: KEY });
afterAll(() => fake.server.stop(true));

let home: string;
beforeEach(() => {
	fake.reset();
	home = mkdtempSync(join(tmpdir(), "kinema-e2e-"));
});

async function kinema(args: string[]) {
	const proc = Bun.spawn([process.execPath, CLI, ...args], {
		cwd: home,
		env: {
			PATH: process.env.PATH ?? "",
			HOME: home,
			KINEMA_HOME: join(home, ".kinema"),
			KINEMA_KEYSTORE: "file",
			KINEMA_SERVER: fake.origin,
			KINEMA_API_KEY: KEY,
		},
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { stdout, stderr, code };
}

/** Runs with --json and checks stdout is exactly one JSON document. */
async function json(args: string[]) {
	const res = await kinema([...args, "--json"]);
	let parsed: unknown;
	try {
		parsed = JSON.parse(res.stdout);
	} catch {
		throw new Error(`stdout is not JSON (exit ${res.code}):\n${res.stdout}\nstderr:\n${res.stderr}`);
	}
	// biome-ignore lint/suspicious/noExplicitAny: test access to the API's JSON
	return { ...res, data: parsed as any };
}

const sent = (method: string, path: string) =>
	fake.requests.filter((r) => r.method === method && r.path === path);

describe("selects and stringouts", () => {
	test("add a select with timecodes, list by tag, tag it, export a stringout, delete with --yes", async () => {
		// 0:01:12 is mm:ss:ff at the video's 25 fps; 00:00:04.500 needs no frame rate.
		const added = await json([
			"selects",
			"add",
			"r1",
			"--in",
			"0:01:12",
			"--out",
			"00:00:04.500",
			"--name",
			"Hero line",
			"--tag",
			"hero,interview",
			"--color",
			"green",
		]);
		expect(added.code).toBe(0);
		expect(sent("POST", "/api/selects")[0]?.body).toEqual({
			videoId: "r1",
			start: 1.48,
			end: 4.5,
			name: "Hero line",
			tags: ["hero", "interview"],
			color: "green",
		});
		const selectId = added.data.select.id as string;
		const second = await json(["selects", "add", "r2", "--in", "2", "--out", "3"]);
		const secondId = second.data.select.id as string;

		const listed = await json(["selects", "ls", "--tag", "hero", "--folder", "p1", "--sort", "time"]);
		expect(listed.data.data.map((s: { id: string }) => s.id)).toEqual([selectId]);
		const search = sent("GET", "/api/selects").at(-1)?.search ?? "";
		expect(search).toContain("tag=hero");
		expect(search).toContain("ancestor=p1");
		expect(search).toContain("sort=time");

		const tagged = await json(["selects", "tag", selectId, "approved", "--rm", "interview"]);
		expect(tagged.data.select.tags).toEqual(["hero", "approved"]);
		// Conditional on the etag just read.
		expect(sent("PATCH", `/api/selects/${selectId}`)[0]?.headers.get("if-match")).toBe(
			`"${added.data.select.etag}"`,
		);

		const created = await json(["stringout", "new", "Pulls", selectId]);
		const stringoutId = created.data.stringout.id as string;
		await json(["stringout", "add", stringoutId, secondId, "--at", "0"]);
		const shown = await json(["stringout", "show", stringoutId]);
		expect(shown.data.stringout.items.map((i: { selectId: string }) => i.selectId)).toEqual([
			secondId,
			selectId,
		]);
		const ordered = await json(["stringout", "order", stringoutId, selectId, secondId]);
		expect(ordered.data.stringout.items.map((i: { selectId: string }) => i.selectId)).toEqual([
			selectId,
			secondId,
		]);

		const edl = await kinema(["stringout", "export", stringoutId, "--format", "edl", "-o", "out/"]);
		expect(edl.code).toBe(0);
		expect(readFileSync(join(home, "out", "Pulls.edl"), "utf8")).toContain("Hero line");
		const otio = await json(["stringout", "export", stringoutId]);
		expect(otio.data).toMatchObject({ format: "otio", content: { OTIO_SCHEMA: "Timeline.1" } });

		// In a stringout: refused without --yes (exit 2), nothing deleted.
		const refused = await json(["selects", "rm", selectId]);
		expect(refused.code).toBe(EXIT.usage);
		expect(refused.data.error.message).toContain("1 stringout item");
		expect(fake.db.selects.has(selectId)).toBe(true);
		const removed = await json(["selects", "rm", selectId, "--yes"]);
		expect(removed.data).toMatchObject({ deleted: true, removesItems: 1 });
	});

	test("bad flags are usage errors before any request", async () => {
		const color = await json(["selects", "add", "r1", "--in", "1", "--out", "2", "--color", "mauve"]);
		expect(color.code).toBe(EXIT.usage);
		const noOut = await json(["selects", "add", "r1", "--in", "1"]);
		expect(noOut.code).toBe(EXIT.usage);
		const format = await json(["stringout", "export", "so1", "--format", "aaf"]);
		expect(format.code).toBe(EXIT.usage);
		expect(sent("POST", "/api/selects")).toHaveLength(0);
	});
});

describe("collections", () => {
	test("smart and manual collections; add and rm videos; list videos", async () => {
		const smart = await json(["collection", "new", "Raw", "--smart", '{"kind":"raw"}']);
		expect(smart.data.collection).toMatchObject({ kind: "smart", filter: { kind: "raw" } });
		const videos = await json(["collection", "videos", smart.data.collection.id]);
		expect(videos.data.data.map((v: { id: string }) => v.id).sort()).toEqual(["r1", "r2"]);

		const manual = await json(["collection", "new", "Picks", "--manual", "v1"]);
		const id = manual.data.collection.id as string;
		await json(["collection", "add", id, "r1", "r2"]);
		const after = await json(["collection", "rm", id, "v1"]);
		expect(after.data.collection.videoIds).toEqual(["r1", "r2"]);
		expect(sent("POST", `/api/collections/${id}/videos`).map((r) => r.body)).toEqual([
			{ add: ["r1", "r2"] },
			{ remove: ["v1"] },
		]);

		const both = await json(["collection", "new", "X", "--smart", "{}", "--manual"]);
		expect(both.code).toBe(EXIT.usage);
		const badJson = await json(["collection", "new", "X", "--smart", "{kind:raw}"]);
		expect(badJson.code).toBe(EXIT.usage);
	});
});

describe("media search, shots and the index", () => {
	test("find --types frames,shots prints timed hits", async () => {
		const res = await kinema(["find", "carousel", "--types", "frames,shots"]);
		expect(res.code).toBe(0);
		expect(sent("GET", "/api/search")[0]?.search).toContain("types=frames%2Cshots");
		expect(res.stdout).toMatch(/r1\s+0:41\.20–0:58\.90\s+visual\s+0\.831\s+C0040\s+sh1/);
		const bad = await json(["find", "x", "--types", "pixels"]);
		expect(bad.code).toBe(EXIT.usage);
	});

	test("shots lists; shots show reads one; shots tag adds and removes by difference", async () => {
		const list = await json(["shots", "v1"]);
		expect(list.data.data).toHaveLength(2);
		const shown = await json(["shots", "show", "sh1"]);
		expect(shown.data.shot.id).toBe("sh1");
		const tagged = await json(["shots", "tag", "sh1", "--add", "hero,night"]);
		expect(tagged.data.shot.tags).toEqual(["hero", "night"]);
		expect(sent("PATCH", "/api/shots/sh1/tags")[0]?.body).toEqual({ addTags: ["hero", "night"] });
		expect(sent("PATCH", "/api/shots/sh1/tags")[0]?.headers.get("if-match")).toBeNull();
		const removed = await json(["shots", "tag", "sh1", "--video", "v1", "--rm", "HERO"]);
		expect(removed.data.shot.tags).toEqual(["night"]);
		const missing = await json(["shots", "tag", "nope", "--add", "x"]);
		expect(missing.code).toBe(EXIT.notFound);
		const nothing = await json(["shots", "tag", "sh1"]);
		expect(nothing.code).toBe(EXIT.usage);
		expect((await json(["shots", "show", "nope"])).code).toBe(EXIT.notFound);
	});

	test("index shows the status; --rebuild queues one", async () => {
		expect((await json(["index", "v1"])).data.index.status).toBe("ready");
		const rebuilt = await json(["index", "v1", "--rebuild"]);
		expect(rebuilt.data.index.status).toBe("queued");
		expect(sent("POST", "/api/videos/v1/index")[0]?.body).toEqual({ requestShots: true });
	});
});

describe("clips and timelines", () => {
	test("clip without --wait prints the clip; -o waits for the review MP4 and saves it", async () => {
		const queued = await json(["clip", "v1", "--in", "1:02", "--out", "1:10"]);
		expect(queued.data.clip).toMatchObject({ status: "preparing", start: 62, end: 70, source: "review" });

		fake.db.clipPolls = 1;
		const saved = await json(["clip", "v1", "--in", "1:02", "--out", "1:10", "-o", "pull.mp4"]);
		expect(saved.code).toBe(0);
		expect(saved.data).toMatchObject({ clip: { status: "ready" }, bytes: 300 });
		expect(readFileSync(join(home, "pull.mp4")).length).toBe(300);
		// Saving over an existing file is refused.
		const again = await json(["clip", "v1", "--in", "1:02", "--out", "1:10", "-o", "pull.mp4"]);
		expect(again.code).toBe(EXIT.conflict);
		const tooShort = await json(["clip", "v1", "--in", "1", "--out", "1.2"]);
		expect(tooShort.code).toBe(EXIT.usage);
	});

	test("clip rm deletes a clip; --dry-run only says what would go", async () => {
		const { clip } = (await json(["clip", "v1", "--in", "1:02", "--out", "1:10"])).data;
		const dry = await json(["clip", "rm", clip.id, "--dry-run"]);
		expect(dry.data).toMatchObject({ dryRun: true, deleted: false, removes: { muxAsset: true } });
		expect(sent("DELETE", `/api/clips/${clip.id}`)[0]?.search).toBe("?dryRun=true");
		const done = await kinema(["clip", "rm", clip.id]);
		expect(done.stdout).toContain(`deleted ${clip.id}`);
		expect((await json(["clip", "rm", clip.id])).code).toBe(EXIT.notFound);
		expect((await json(["clip", "rm"])).code).toBe(EXIT.usage);
	});

	test("timeline export to a file or stdout; import with --dry-run and --mode", async () => {
		const xml = await kinema(["timeline", "export", "v1", "--format", "xmeml", "--status", "open"]);
		expect(xml.stdout).toContain("<xmeml>");
		expect(sent("GET", "/api/videos/v1/timeline")[0]?.search).toBe("?format=xmeml&status=open");
		const saved = await json(["timeline", "export", "v1", "--format", "edl", "-o", "notes/"]);
		expect(saved.data).toMatchObject({ format: "edl", filename: "C0040.edl" });

		writeFileSync(join(home, "edit.edl"), "TITLE: x\n001  C0040 V C 00:00:01:00 00:00:02:00\n");
		const dry = await json(["timeline", "import", "v1", "edit.edl", "--dry-run", "--mode", "add"]);
		expect(dry.data).toMatchObject({ applied: false, matched: [{ video: { id: "r1" } }] });
		const req = sent("POST", "/api/videos/v1/timeline")[0];
		expect(req?.search).toBe("?dryRun=true");
		expect(req?.body).toMatchObject({ format: "edl", mode: "add" });
		const human = await kinema(["timeline", "import", "v1", "edit.edl"]);
		expect(human.stdout).toContain("matched 1, unmatched 1");
		const unknown = await json(["timeline", "import", "v1", "edit.txt"]);
		expect(unknown.code).toBe(EXIT.usage);
	});
});

describe("inbox, reactions, seen-by", () => {
	test("inbox is unread by default; --read and --read-all mark them", async () => {
		const n = (id: string, readAt: number | null) => ({
			id,
			type: "mention" as const,
			title: `Ada mentioned you (${id})`,
			body: "",
			createdAt: 1_700_000_000_000,
			readAt,
			actor: null,
			folderId: "p1",
			videoId: "v1",
			commentId: null,
			timestampSeconds: 12.5,
			video: null,
			links: { app: "", web: "" },
			desktop: true,
			eventId: null,
		});
		fake.db.notifications = [n("n1", null), n("n2", null), n("n3", 5)];
		const unread = await json(["inbox"]);
		expect(unread.data.data.map((x: { id: string }) => x.id)).toEqual(["n1", "n2"]);
		expect(sent("GET", "/api/notifications")[0]?.search).toContain("unread=true");
		const all = await json(["inbox", "--all"]);
		expect(all.data.data).toHaveLength(3);
		expect((await json(["inbox", "--read", "n1"])).data).toEqual({ updated: 1, unreadCount: 1 });
		expect((await json(["inbox", "--read-all"])).data).toEqual({ updated: 1, unreadCount: 0 });
		expect((await json(["inbox", "--read"])).code).toBe(EXIT.usage);
	});

	test("react adds and --rm removes; the emoji is URL-encoded", async () => {
		const added = await json(["react", "c1", "👍"]);
		expect(added.data.reactions).toEqual([expect.objectContaining({ emoji: "👍", count: 1 })]);
		expect(fake.requests.at(-1)?.path).toBe(`/api/comments/c1/reactions/${encodeURIComponent("👍")}`);
		const removed = await json(["react", "c1", "👍", "--rm"]);
		expect(removed.data.reactions).toEqual([]);
		expect(fake.requests.at(-1)?.method).toBe("DELETE");
	});

	test("seen prints who watched what; --unseen asks for members who haven't started", async () => {
		fake.db.views = [
			{
				videoId: "v1",
				user: { id: "u1", name: "Ada Editor", email: "ada@example.com", avatarUrl: null },
				watchedSeconds: 60,
				percentWatched: 0.48,
				watchedRanges: [{ start: 0, end: 60 }],
				lastPositionSeconds: 60,
				completed: false,
				firstSeenAt: 1,
				lastSeenAt: 1_700_000_000_000,
			},
		];
		const res = await kinema(["seen", "v1"]);
		expect(res.stdout).toMatch(/Ada Editor\s+48%\s+0:00\.00–1:00\.00/);
		await json(["seen", "v1", "--unseen"]);
		expect(sent("GET", "/api/videos/v1/views").at(-1)?.search).toContain("members=unseen");
	});
});

describe("storage and verify", () => {
	test("storage for the team and for a folder; verify --wait reports the match", async () => {
		expect((await json(["storage"])).data.storage.scope.folder).toBeNull();
		const folder = await json(["storage", "--folder", "p1"]);
		expect(folder.data.storage.scope.folder.id).toBe("p1");
		const human = await kinema(["storage"]);
		expect(human.stdout).toContain("cost/month");

		const queued = await json(["verify", "v1"]);
		expect(queued.data.job.status).toBe("queued");
		const done = await json(["verify", "v1", "--role", "proxy", "--wait"]);
		expect(done.code).toBe(0);
		expect(done.data.job).toMatchObject({ status: "succeeded", role: "proxy", result: { match: true } });
		expect((await json(["verify", "v1", "--role", "both"])).code).toBe(EXIT.usage);
	});

	test("every new command has help", async () => {
		for (const name of [
			"selects",
			"stringout",
			"collection",
			"shots",
			"index",
			"clip",
			"timeline",
			"inbox",
			"react",
			"seen",
			"storage",
			"verify",
		]) {
			const res = await kinema(["help", name]);
			expect(res.code).toBe(0);
			expect(res.stdout).toContain(`kinema ${name}:`);
		}
		const recipes = await kinema(["help", "recipes"]);
		expect(recipes.stdout).toContain("stringout export");
	});
});
