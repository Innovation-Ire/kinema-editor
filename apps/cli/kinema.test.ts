// End to end: runs `bun apps/cli/kinema.ts` as a subprocess against the in-process
// fake server, as an agent would, and checks stdout, stderr and exit codes.

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT } from "./lib/errors.ts";
import { stateIdFor, type UploadState } from "./lib/state.ts";
import { fakeServer, makeEvent, makeVideo } from "./test/fake-server.ts";

const CLI = join(import.meta.dir, "kinema.ts");
const KEY = "knm_abc123_s3cret";
const fake = fakeServer({ apiKey: KEY });
afterAll(() => fake.server.stop(true));

let home: string;
beforeEach(() => {
	fake.reset();
	home = mkdtempSync(join(tmpdir(), "kinema-e2e-"));
});

async function kinema(
	args: string[],
	opts: { env?: Record<string, string | undefined>; stdin?: string } = {},
) {
	const env: Record<string, string> = {
		PATH: process.env.PATH ?? "",
		HOME: home,
		KINEMA_HOME: join(home, ".kinema"),
		KINEMA_KEYSTORE: "file",
		KINEMA_SERVER: fake.origin,
		KINEMA_API_KEY: KEY,
	};
	for (const [k, v] of Object.entries(opts.env ?? {})) {
		if (v === undefined) delete env[k];
		else env[k] = v;
	}
	const proc = Bun.spawn([process.execPath, CLI, ...args], {
		cwd: home,
		env,
		stdin: opts.stdin === undefined ? "ignore" : new TextEncoder().encode(opts.stdin),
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
async function json(args: string[], opts?: Parameters<typeof kinema>[1]) {
	const res = await kinema([...args, "--json"], opts);
	let parsed: unknown;
	try {
		parsed = JSON.parse(res.stdout);
	} catch {
		throw new Error(`stdout is not JSON (exit ${res.code}):\n${res.stdout}\nstderr:\n${res.stderr}`);
	}
	return { ...res, data: parsed as Record<string, unknown> & { error?: Record<string, unknown> } };
}

describe("--json output", () => {
	test("read commands print one JSON document and nothing else on stdout", async () => {
		for (const args of [
			["ls"],
			["ls", "p1"],
			["video", "v1"],
			["comments", "v1"],
			["find", "launch"],
			["whoami"],
		]) {
			const res = await json(args);
			expect(res.code).toBe(0);
		}
		const ls = await json(["ls", "p1"]);
		expect(Object.keys(ls.data)).toEqual(["folder"]);
		expect(Object.keys(ls.data.folder as object)).toEqual(
			expect.arrayContaining(["path", "children", "videos"]),
		);
		const top = await json(["ls"]);
		expect(top.data).toMatchObject({ data: [{ id: "p1" }], nextCursor: null });
		expect(fake.requests.find((r) => r.path === "/api/folders")?.search).toContain("parent=root");
		const who = await json(["whoami"]);
		expect(who.data).toMatchObject({ via: "api_key", keySource: "env", server: fake.origin });
		expect(fake.requests.every((r) => r.headers.get("authorization") === `Bearer ${KEY}`)).toBe(true);
	});

	test("comment at mm:ss:ff uses the video's frame rate, then replies and resolve", async () => {
		const posted = await json(["comment", "v1", "--at", "0:01:12", "Hold", "this", "shot"]);
		expect(posted.code).toBe(0);
		const comment = posted.data.comment as { id: string; timestampSeconds: number; text: string };
		expect(comment).toMatchObject({ timestampSeconds: 1.48, text: "Hold this shot" }); // 12 frames at 25 fps
		const reply = await json(["comment", "v1", "--reply-to", comment.id, "Done"]);
		expect(reply.data.comment).toMatchObject({ parentId: comment.id, timestampSeconds: 1.48 });
		expect((await json(["resolve", comment.id])).data.comment).toMatchObject({ resolved: true });
		const open = await json(["comments", "v1", "--open"]);
		expect(open.data).toEqual({ data: [], nextCursor: null });
	});

	test("downloads keep stdout to the JSON result", async () => {
		fake.db.files.set("C0040.MP4", new Uint8Array(5000).fill(7));
		const res = await json(["download", "v1", "--out", "clips/"]);
		expect(res.code).toBe(0);
		expect(res.data).toMatchObject({ bytes: 5000, resumedFromBytes: 0, filename: "C0040.MP4" });
		expect(readFileSync(join(home, "clips", "C0040.MP4")).length).toBe(5000);
		// Progress (throttled to every 10 s without a terminal) never reaches stdout.
		expect(res.stdout).not.toContain("download ");
		// A second run would overwrite a finished file: refused as a conflict.
		const again = await json(["download", "v1", "--out", "clips/"]);
		expect(again.code).toBe(EXIT.conflict);
	});

	test("frames are saved into --out with the times in their names", async () => {
		const res = await json(["frames", "v1", "--count", "3", "--out", "sheet"]);
		const frames = res.data.frames as { path: string }[];
		expect(frames).toHaveLength(3);
		expect(frames.every((f) => existsSync(f.path) && f.path.endsWith(".jpg"))).toBe(true);
		expect(frames[0]?.path).toContain("frame-1-20.833s.jpg");
	});

	test("keys create sends the body built from flags and prints the secret once", async () => {
		const res = await json([
			"keys",
			"create",
			"--name",
			"bot",
			"--preset",
			"reviewer",
			"--folder",
			"p1",
			"--expires-days",
			"7",
		]);
		expect(res.data).toMatchObject({ secret: "knm_new1_s3cret" });
		expect(fake.db.createdKeys.at(-1)).toEqual({
			name: "bot",
			preset: "reviewer",
			constraints: { folderIds: ["p1"], videoKinds: null, allowedIps: null, rateLimitPerMinute: null },
			expiresInDays: 7,
		});
	});

	test("events tail prints NDJSON and stops after --count", async () => {
		fake.db.events = [1, 2, 3, 4].map((id) =>
			makeEvent(id, { type: id === 3 ? "comment.created" : "video.ready" }),
		);
		const res = await kinema(["events", "tail", "--types", "video.ready", "--count", "2", "--json"]);
		expect(res.code).toBe(0);
		const lines = res.stdout.trim().split("\n");
		expect(lines.map((l) => (JSON.parse(l) as { id: number }).id)).toEqual([1, 2]);
		expect(fake.requests.find((r) => r.path === "/api/events/stream")?.search).toContain("types=video.ready");
	});

	test("kinema api is a raw escape hatch under /api", async () => {
		const res = await json(["api", "get", "/videos/v1"]);
		expect(res.data).toMatchObject({ video: { id: "v1" } });
		const patched = await json(["api", "PATCH", "videos/v1", "--data", '{"title":"Final"}']);
		expect(patched.data).toMatchObject({ video: { title: "Final" } });
		expect(fake.requests.at(-1)).toMatchObject({
			method: "PATCH",
			path: "/api/videos/v1",
			body: { title: "Final" },
		});
	});

	test("frame --out creates missing directories", async () => {
		const res = await json(["frame", "v1", "--at", "1:02", "--out", "shots/hero.jpg"]);
		expect(res.data).toMatchObject({ timeSeconds: 62 });
		expect(String(res.data.path)).toEndWith("/shots/hero.jpg");
		expect(existsSync(join(home, "shots", "hero.jpg"))).toBe(true);
	});

	test("help is available as JSON too", async () => {
		const res = await json(["help"]);
		expect((res.data.commands as { name: string }[]).map((c) => c.name)).toContain("events");
	});
});

describe("errors and exit codes", () => {
	test("not found: exit 4, the error as JSON on stdout, a readable line on stderr", async () => {
		const res = await json(["video", "nope"]);
		expect(res.code).toBe(EXIT.notFound);
		expect(res.data.error).toMatchObject({ code: "not_found", status: 404, exitCode: 4 });
		expect(res.stderr).toContain("error: Video not found.");
	});

	test("a missing scope: exit 3, naming the scope", async () => {
		fake.respondOnce(
			"PATCH /api/videos/v1",
			fake.apiError(
				403,
				"insufficient_scope",
				"requires videos:write",
				{},
				{
					details: { missingScopes: ["videos:write"] },
				},
			),
		);
		const res = await json(["status-set", "v1", "done"]);
		expect(res.code).toBe(EXIT.auth);
		expect(res.data.error).toMatchObject({ code: "insufficient_scope", scope: "videos:write" });
	});

	test("an expired key: exit 3 with what to do", async () => {
		fake.respondOnce("GET /api/folders", fake.apiError(401, "api_key_expired", "this API key expired"));
		const res = await json(["ls"]);
		expect(res.code).toBe(EXIT.auth);
		expect(res.data.error?.hint).toContain("kinema login --key");
	});

	test("usage errors exit 2 in both modes", async () => {
		expect((await json(["status-set", "v1", "shipped"])).code).toBe(EXIT.usage);
		expect((await json(["frame", "v1"])).data.error).toMatchObject({ code: "usage" });
		const plain = await kinema(["comment", "v1", "--at", "soon", "hi"]);
		expect(plain.code).toBe(EXIT.usage);
		expect(plain.stdout).toBe("");
		expect(plain.stderr).toContain("can't read the time");
	});

	test("rm needs --yes", async () => {
		const refused = await json(["rm", "r2"]);
		expect(refused.code).toBe(EXIT.usage);
		expect(refused.data.error?.message).toContain('video "C0041"');
		// The refusal was a dry run: nothing deleted yet.
		expect(fake.requests.find((r) => r.method === "DELETE")?.search).toContain("dryRun=true");
		const done = await json(["rm", "r2", "--yes"]);
		expect(done.data).toMatchObject({
			type: "video",
			id: "r2",
			deleted: true,
			dryRun: false,
			videoIds: ["r2"],
		});
	});
});

describe("v2 commands", () => {
	function clip(name: string, size = 1000): string {
		const path = join(home, name);
		writeFileSync(
			path,
			new Uint8Array(size).map((_, i) => (i * 13 + name.length) % 251),
		);
		return path;
	}

	test("upload a cut, a new version and a variant; versions, pick, variant rename", async () => {
		const cut = await json(["upload", clip("Launch.mp4"), "--folder", "p1", "--kind", "cut", "--no-proxy"]);
		expect(cut.code).toBe(0);
		const [first] = cut.data.uploads as { videoId: string; folderId: string; done: boolean }[];
		expect(first).toMatchObject({ folderId: "p1", done: true });
		const cutId = first?.videoId as string;
		// Small files go in one PUT; the create carried an Idempotency-Key saved first.
		expect(fake.calls.filePuts.at(-1)).toMatchObject({ videoId: cutId, role: "source", bytes: 1000 });
		const create = fake.requests.find((r) => r.method === "POST" && r.path === "/api/videos");
		expect(create?.body).toMatchObject({
			folderId: "p1",
			kind: "cut",
			title: "Launch",
			resolutionTier: "2160p",
		});
		expect(create?.headers.get("idempotency-key")).toMatch(/^[0-9a-f-]{36}$/);

		const v2 = await json(["upload", clip("Launch v2.mp4"), "--version-of", cutId, "--no-proxy"]);
		const v2Id = (v2.data.uploads as { videoId: string }[])[0]?.videoId as string;
		expect(fake.requests.some((r) => r.method === "POST" && r.path === `/api/videos/${cutId}/versions`)).toBe(
			true,
		);

		const steel = await json([
			"upload",
			clip("Launch steel.mp4"),
			"--variant-of",
			v2Id,
			"--variant",
			"Steel blue",
			"--no-proxy",
		]);
		expect(steel.code).toBe(0);
		const steelId = (steel.data.uploads as { videoId: string }[])[0]?.videoId as string;
		expect(fake.requests.find((r) => r.path === `/api/videos/${v2Id}/variants`)?.body).toMatchObject({
			variant: "Steel blue",
			title: "Launch",
		});

		const versions = await json(["versions", cutId]);
		const groups = versions.data.data as {
			versionNumber: number;
			variants: { id: string; variant: string | null }[];
		}[];
		expect(groups.map((g) => g.versionNumber)).toEqual([1, 2]);
		expect(groups[1]?.variants.map((v) => v.id)).toEqual([v2Id, steelId]);

		const picked = await json(["pick", steelId]);
		expect(picked.data.video).toMatchObject({ id: steelId, picked: true, isHead: true });
		const renamed = await json(["variant", "rename", steelId, "Steel", "grey"]);
		expect(renamed.data.video).toMatchObject({ variant: "Steel grey" });

		const plain = await kinema(["versions", cutId]);
		expect(plain.stdout).toContain('"Steel grey"');
		expect(plain.stdout).toContain("picked");
	});

	test("--project still works for upload, with a warning", async () => {
		const res = await json(["upload", clip("Old.mp4"), "--project", "p1", "--no-proxy"]);
		expect(res.code).toBe(0);
		expect(res.stderr).toContain("--project is now --folder");
	});

	test("--variant-of needs --variant; raw clips have no versions", async () => {
		expect((await json(["upload", clip("x.mp4"), "--variant-of", "v1", "--no-proxy"])).code).toBe(EXIT.usage);
		const raw = await json(["upload", clip("y.mp4"), "--version-of", "r1", "--no-proxy"]);
		expect(raw.code).toBe(EXIT.usage);
		expect(raw.data.error?.message).toContain("raw clip");
	});

	test("put sends a small file in one request; import hands Kinema a URL", async () => {
		const put = await json(["put", clip("Still.mov", 2048), "--folder", "p1", "--kind", "raw"]);
		expect(put.code).toBe(0);
		expect(put.data.video).toMatchObject({
			title: "Still",
			source: { status: "ready", method: "put", sizeBytes: 2048 },
		});

		const imported = await json([
			"import",
			"https://files.example.com/a/Drone%2001.mp4?sig=x",
			"--folder",
			"p1",
		]);
		expect(imported.code).toBe(0);
		expect(imported.data.video).toMatchObject({ title: "Drone 01", source: { method: "import" } });
		expect(fake.calls.imports.at(-1)).toEqual({
			url: "https://files.example.com/a/Drone%2001.mp4?sig=x",
			filename: "Drone 01.mp4",
		});
		expect((await json(["import", "http://insecure.example.com/x.mp4", "--folder", "p1"])).code).toBe(
			EXIT.usage,
		);
	});

	test("range comments with a drawing; a bad drawing is refused before sending", async () => {
		const drawing = join(home, "box.json");
		writeFileSync(
			drawing,
			JSON.stringify({
				v: 1,
				shapes: [{ type: "rect", color: "red", width: 0.004, x: 0.1, y: 0.1, w: 0.3, h: 0.2 }],
			}),
		);
		const res = await json([
			"comment",
			"v1",
			"--at",
			"0:12",
			"--to",
			"0:18",
			"--annotation",
			drawing,
			"Too",
			"long",
		]);
		if (res.code !== 0) throw new Error(res.stderr);
		expect(res.data.comment).toMatchObject({
			timestampSeconds: 12,
			range: { start: 12, end: 18 },
			text: "Too long",
		});
		expect((res.data.comment as { annotation: unknown }).annotation).not.toBeNull();

		writeFileSync(drawing, JSON.stringify({ shapes: "nope" }));
		const bad = await json(["comment", "v1", "--at", "0:12", "--annotation", drawing, "x"]);
		expect(bad.code).toBe(EXIT.usage);
		expect(bad.data.error?.message).toContain("not a valid drawing");
		expect((await json(["comment", "v1", "--at", "0:18", "--to", "0:12", "x"])).code).toBe(EXIT.usage);
	});

	test("team-wide comments: --open, --mentions-me, --folder, --stack map to the API's filters", async () => {
		await json(["comment", "v1", "--at", "3", "@Ada Editor can you check this"]);
		const res = await json(["comments", "--open", "--mentions-me", "--folder", "p1", "--stack", "v1"]);
		expect(res.code).toBe(0);
		const search = new URLSearchParams(fake.requests.at(-1)?.search);
		expect(Object.fromEntries(search)).toMatchObject({
			status: "open",
			mentions: "me",
			ancestor: "p1",
			stack: "v1",
			sort: "-created",
			expand: "video",
		});
		expect((res.data.data as { text: string }[]).map((c) => c.text)).toEqual([
			"@Ada Editor can you check this",
		]);
	});

	test("link add and rm", async () => {
		// (An earlier test deleted r2.)
		fake.db.videos.set("r2", makeVideo({ id: "r2", kind: "raw", title: "C0041", resolutionTier: "1080p" }));
		const added = await json(["link", "add", "v1", "r2"]);
		expect((added.data.data as { id: string }[]).map((v) => v.id)).toEqual(["r1", "r2"]);
		const removed = await json(["link", "rm", "v1", "r1"]);
		expect((removed.data.data as { id: string }[]).map((v) => v.id)).toEqual(["r2"]);
	});

	test("--if-match makes an edit conditional; a stale etag exits 5 with the current one", async () => {
		const { data } = await json(["video", "v1"]);
		const etag = (data.video as { etag: string }).etag;
		expect((await json(["status-set", "v1", "rework", "--if-match", etag])).code).toBe(0);
		const stale = await json(["status-set", "v1", "done", "--if-match", etag]);
		expect(stale.code).toBe(EXIT.conflict);
		expect(stale.data.error).toMatchObject({ code: "precondition_failed" });
		expect(stale.data.error?.etag).toBeString();
	});

	test("rm --dry-run says what would go and deletes nothing", async () => {
		const res = await json(["rm", "p1", "--dry-run"]);
		expect(res.code).toBe(0);
		expect(res.data).toMatchObject({ type: "folder", dryRun: true, deleted: false, removes: { folders: 1 } });
		expect(fake.db.folders.has("p1")).toBe(true);
	});

	test("batch runs requests in one round trip and exits with the first failure", async () => {
		const file = join(home, "batch.json");
		writeFileSync(
			file,
			JSON.stringify([
				{ method: "GET", path: "/videos/v1" },
				{ method: "GET", path: "/videos/missing" },
				{ method: "GET", path: "/whoami" },
			]),
		);
		const res = await json(["batch", file]);
		expect(res.code).toBe(EXIT.notFound);
		expect((res.data.results as { status: number }[]).map((r) => r.status)).toEqual([200, 404, 200]);
		const stopped = await json(["batch", file, "--stop-on-error"]);
		expect((stopped.data.results as { skipped: boolean }[]).map((r) => r.skipped)).toEqual([
			false,
			false,
			true,
		]);
		writeFileSync(file, JSON.stringify([{ method: "GET", path: "no-slash" }]));
		expect((await json(["batch", file])).code).toBe(EXIT.usage);
	});
});

const hasFfmpeg = Bun.which("ffmpeg") !== null && Bun.which("ffprobe") !== null;

describe("qc", () => {
	/** A 2 s 320x180 H.264 + AAC clip, tagged Rec.709. */
	async function testClip(name: string): Promise<string> {
		const path = join(home, name);
		const proc = Bun.spawn(
			[
				"ffmpeg",
				"-v",
				"error",
				"-f",
				"lavfi",
				"-i",
				"testsrc2=size=320x180:rate=25:duration=2",
				"-f",
				"lavfi",
				"-i",
				"sine=frequency=440:duration=2",
				"-c:v",
				"libx264",
				"-pix_fmt",
				"yuv420p",
				"-color_primaries",
				"bt709",
				"-color_trc",
				"bt709",
				"-colorspace",
				"bt709",
				"-c:a",
				"aac",
				"-shortest",
				path,
			],
			{ stdout: "ignore", stderr: "pipe" },
		);
		if ((await proc.exited) !== 0) throw new Error(await new Response(proc.stderr).text());
		return path;
	}

	test("qc <videoId> shows the server's report; --run queues a run", async () => {
		const none = await kinema(["qc", "v1"]);
		expect(none.code).toBe(0);
		expect(none.stdout).toContain("no QC report for v1 yet");
		const run = await json(["qc", "v1", "--run", "--role", "proxy"]);
		expect(run.data.run).toMatchObject({ videoId: "v1", role: "proxy", status: "queued" });
		expect(fake.requests.at(-1)).toMatchObject({
			method: "POST",
			path: "/api/videos/v1/qc",
			body: { role: "proxy" },
		});
		const after = await json(["qc", "v1"]);
		expect(after.data).toMatchObject({ report: null, run: { status: "queued" } });
	});

	test.skipIf(!hasFfmpeg)(
		"qc <file> runs the checks locally with the team's profile",
		async () => {
			const res = await json(["qc", await testClip("qc.mp4")]);
			expect([0, 1]).toContain(res.code);
			expect(["pass", "warn", "fail"]).toContain(res.data.summary as string);
			expect((res.data.checks as { id: string }[]).map((c) => c.id)).toContain("loudness");
			expect(fake.requests.some((r) => r.path === "/api/qc/profile")).toBe(true);
			const plain = await kinema(["qc", join(home, "qc.mp4")]);
			expect(plain.stdout).toMatch(/^QC (PASS|WARN|FAIL) /);
		},
		60_000,
	);

	test.skipIf(!hasFfmpeg)(
		"upload runs an advisory QC pre-flight on a cut's original; --no-qc skips it",
		async () => {
			const clip = await testClip("qc_cut.mp4");
			const res = await kinema(["upload", clip, "--folder", "p1", "--kind", "cut", "--no-proxy"]);
			expect(res.code).toBe(0);
			expect(res.stdout + res.stderr).toMatch(/QC (PASS|WARN|FAIL) /);
			const raw = await testClip("qc_raw.mp4");
			const skipped = await kinema([
				"upload",
				raw,
				"--folder",
				"p1",
				"--kind",
				"cut",
				"--no-proxy",
				"--no-qc",
			]);
			expect(skipped.code).toBe(0);
			expect(skipped.stdout + skipped.stderr).not.toContain("QC ");
		},
		60_000,
	);

	test("a QC pre-flight that can't run never blocks the upload", async () => {
		const path = join(home, "not-a-video.mp4");
		writeFileSync(path, new Uint8Array(500).fill(3));
		const res = await kinema(["upload", path, "--folder", "p1", "--kind", "cut", "--no-proxy"]);
		expect(res.code).toBe(0);
		expect(res.stderr).toContain("QC pre-flight skipped");
	});
});

describe("resuming an upload the v1 CLI started", () => {
	test("kinema resume continues it on /uploads/:uploadId, re-pointed with --server, with --force-lut kept", async () => {
		// A source file, its review copy already up, and its original 6 of 16 parts in.
		const path = join(home, "C0147.MP4");
		const bytes = new Uint8Array(1000).map((_, i) => (i * 7) % 251);
		writeFileSync(path, bytes);
		const { size, mtimeMs } = statSync(path);
		const r2UploadId = "AJx8-2vQ_v1-upload";
		const seeded = fake.seedUpload("r1", "source", r2UploadId, bytes, [1, 2, 3, 4, 5, 6], "C0147.MP4");
		const cube = join(home, "SL3SG3Ctos709.cube");
		writeFileSync(cube, "LUT_3D_SIZE 2\n");
		// Exactly the v1 format: projectId, no method, no createKey/forceLut.
		const id = stateIdFor(path, size, mtimeMs);
		const v1State = {
			version: 1,
			id,
			server: "https://kinema.example.invalid",
			projectId: "p1",
			kind: "raw",
			title: "C0147",
			resolutionTier: "1080p",
			versionOf: null,
			videoId: "r1",
			source: { path, sizeBytes: size, mtimeMs },
			withProxy: true,
			lut: cube,
			noLut: false,
			uploads: {
				proxy: {
					path: join(home, "proxy.mp4"),
					filename: "C0147_review.mp4",
					contentType: "video/mp4",
					sizeBytes: 10,
					mtimeMs: 1,
					key: "raw/r1/proxy/C0147_review.mp4",
					uploadId: "done-proxy",
					partSizeBytes: 67108864,
					partCount: 1,
					etags: { "1": '"p"' },
					completed: true,
				},
				source: {
					path,
					filename: "C0147.MP4",
					contentType: "video/mp4",
					sizeBytes: size,
					mtimeMs,
					key: "raw/r1/C0147.MP4",
					uploadId: r2UploadId,
					partSizeBytes: 64,
					partCount: 16,
					etags: { "1": '"etag-1-64"', "2": '"etag-2-64"', "3": '"etag-3-64"' },
					completed: false,
				},
			},
			createdAt: 1,
			updatedAt: 1,
		};
		const dir = join(home, ".kinema", "uploads");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, `${id}.json`), JSON.stringify(v1State, null, 2));
		fake.calls.start = 0;
		fake.calls.put = [];

		const res = await json(["resume", path, "--force-lut", "--lut", cube, "--server", fake.origin]);
		if (res.code !== 0) throw new Error(res.stderr);
		expect(fake.calls.start).toBe(0); // no new upload: the v1 one carried on
		expect(fake.calls.put.sort((a, b) => a - b)).toEqual([7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
		expect(fake.calls.complete.at(-1)).toBe(r2UploadId);
		expect(seeded.completed).toEqual(bytes);
		expect(res.stderr).toContain(`continuing on ${fake.origin}`);
		expect(res.stderr).toContain("review copy is already uploaded");

		const saved = JSON.parse(readFileSync(join(dir, `${id}.json`), "utf8")) as UploadState;
		expect(saved).toMatchObject({ server: fake.origin, forceLut: true, lut: cube, projectId: "p1" });
		expect(saved.uploads.source?.completed).toBe(true);
		const status = await json(["status"]);
		expect(status.data.uploads).toMatchObject([{ id, done: true, folderId: "p1" }]);
	});
});

describe("login, logout and stored keys", () => {
	test("login --key reads stdin, checks the key, stores it; later runs use it", async () => {
		const login = await json(["login", "--key"], { stdin: `${KEY}\n`, env: { KINEMA_API_KEY: undefined } });
		expect(login.code).toBe(0);
		expect(login.data).toMatchObject({ server: fake.origin, store: "file" });
		const creds = join(home, ".kinema", "credentials.json");
		expect(JSON.parse(readFileSync(creds, "utf8"))).toEqual({ [fake.origin]: KEY });

		const who = await json(["whoami"], { env: { KINEMA_API_KEY: undefined } });
		expect(who.data).toMatchObject({ keySource: "file" });

		const logout = await json(["logout"], { env: { KINEMA_API_KEY: undefined } });
		expect(logout.data).toEqual({ server: fake.origin, removed: true });
		expect(JSON.parse(readFileSync(creds, "utf8"))).toEqual({});
	});

	test("a wrong key is not stored", async () => {
		const res = await json(["login", "--key"], {
			stdin: "knm_abc123_wrong",
			env: { KINEMA_API_KEY: undefined },
		});
		expect(res.code).toBe(EXIT.auth);
		expect(existsSync(join(home, ".kinema", "credentials.json"))).toBe(false);
	});

	test("mcp-config leaves the secret out unless asked", async () => {
		const res = await json(["mcp-config"]);
		expect(res.data.command).toBe(
			`claude mcp add --transport http kinema ${fake.origin}/mcp --header "Authorization: Bearer $KINEMA_API_KEY"`,
		);
		expect(res.stdout).not.toContain(KEY);
		const withSecret = await json(["mcp-config", "--include-secret"]);
		expect(withSecret.stdout).toContain(`Bearer ${KEY}`);
	});
});
