import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	createCliRunner,
	type DedupeLookup,
	UploadFailure,
	type UploadRunner,
} from "../src/main/offload/cli-upload.ts";
import { type QueueItem, UploadQueue } from "../src/main/offload/upload-queue.ts";
import { tempDir } from "./offload-fixtures.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const clip = (n: number) => ({
	jobId: "off_1",
	path: `/dest/A042/PRIVATE/M4ROOT/CLIP/C000${n}.MP4`,
	relPath: `PRIVATE/M4ROOT/CLIP/C000${n}.MP4`,
	sha256: String(n).repeat(64),
	sizeBytes: 1000,
	folderId: "fld_1",
	server: "https://kinema-api.example",
});

function queue(file: string, upload: UploadRunner, lookup: DedupeLookup = async () => new Map(), extra = {}) {
	return new UploadQueue({
		file,
		upload,
		lookup,
		onChange: () => undefined,
		log: () => undefined,
		schedule: () => ({ cancel: () => undefined }),
		...extra,
	});
}

const byPath = (items: QueueItem[]) => Object.fromEntries(items.map((i) => [i.relPath.slice(-9), i]));

describe("upload queue", () => {
	it("skips clips Kinema already has (by SHA-256) and uploads the rest from the copy", async () => {
		const dir = tempDir();
		dirs.push(dir);
		const uploaded: string[] = [];
		const lookups: string[][] = [];
		const q = queue(
			join(dir, "uploads.json"),
			async (req, onProgress) => {
				onProgress({ stage: "source", fraction: 0.5 });
				uploaded.push(req.path);
				expect(req).toMatchObject({ folderId: "fld_1", server: "https://kinema-api.example" });
				return { videoId: `vid_${uploaded.length}` };
			},
			async (_server, shas) => {
				lookups.push(shas);
				return new Map([["2".repeat(64), "vid_existing"]]);
			},
		);
		await q.load();
		await q.enqueue([clip(1), clip(2), clip(3)]);
		await q.idle();
		expect(lookups).toEqual([["1".repeat(64), "2".repeat(64), "3".repeat(64)]]);
		expect(uploaded).toEqual([clip(1).path, clip(3).path]);
		const items = byPath(q.list());
		expect(items["C0001.MP4"]).toMatchObject({ status: "done", videoId: "vid_1" });
		expect(items["C0002.MP4"]).toMatchObject({ status: "skipped", videoId: "vid_existing" });
		expect(items["C0003.MP4"]).toMatchObject({ status: "done", videoId: "vid_2" });
	});

	it("dedupes through `kinema api GET /files` with the API's real response", async () => {
		const dir = tempDir();
		dirs.push(dir);
		// files.lookup's shape: a ready copy of clip 2; clip 3 only started uploading.
		const row = (n: number, status: string) =>
			`{ "sha256": "${String(n).repeat(64)}", "videoId": "vid_old_${n}", "folderId": "fld_1", "role": "source", "status": "${status}" }`;
		const bin = join(dir, "kinema");
		writeFileSync(
			bin,
			`#!/bin/sh\necho "$@" >> "${join(dir, "args.log")}"\nprintf '{\\n  "data": [${row(2, "ready")}, ${row(3, "uploading")}],\\n  "nextCursor": null\\n}\\n'\n`,
		);
		chmodSync(bin, 0o755);
		const uploaded: string[] = [];
		const q = queue(
			join(dir, "uploads.json"),
			async (req) => {
				uploaded.push(req.path);
				return { videoId: `vid_new_${uploaded.length}` };
			},
			createCliRunner(() => bin).lookup,
		);
		await q.load();
		await q.enqueue([clip(1), clip(2), clip(3)]);
		await q.idle();
		expect(readFileSync(join(dir, "args.log"), "utf8")).toBe(
			`api GET /files?role=source&sha256=${"1".repeat(64)},${"2".repeat(64)},${"3".repeat(64)}&limit=200 --server https://kinema-api.example --json\n`,
		);
		expect(uploaded).toEqual([clip(1).path, clip(3).path]);
		const items = byPath(q.list());
		expect(items["C0001.MP4"]).toMatchObject({ status: "done", videoId: "vid_new_1" });
		expect(items["C0002.MP4"]).toMatchObject({
			status: "skipped",
			videoId: "vid_old_2",
			message: "Already in Kinema",
		});
		expect(items["C0003.MP4"]).toMatchObject({ status: "done", videoId: "vid_new_2" });
	});

	it("uploads everything when the server can't look up checksums", async () => {
		const dir = tempDir();
		dirs.push(dir);
		let n = 0;
		const q = queue(
			join(dir, "uploads.json"),
			async () => ({ videoId: `vid_${++n}` }),
			async () => null,
		);
		await q.load();
		await q.enqueue([clip(1), clip(2)]);
		await q.idle();
		expect(q.list().map((i) => i.status)).toEqual(["done", "done"]);
	});

	it("persists the queue: a clip in flight when the app stops uploads again after restart", async () => {
		const dir = tempDir();
		dirs.push(dir);
		const file = join(dir, "uploads.json");
		let started!: () => void;
		const inFlight = new Promise<void>((r) => {
			started = r;
		});
		// First run: the upload never finishes (the app quits mid-upload).
		const first = queue(file, () => {
			started();
			return new Promise(() => undefined);
		});
		await first.load();
		await first.enqueue([clip(1), clip(2)]);
		await inFlight;
		const saved = JSON.parse(readFileSync(file, "utf8")) as { items: QueueItem[] };
		expect(saved.items.map((i) => i.status)).toEqual(["uploading", "queued"]);

		// Second run, same file: it picks up where it was.
		const resumedPaths: string[] = [];
		const second = queue(file, async (req) => {
			resumedPaths.push(req.path);
			return { videoId: "vid_x" };
		});
		const loaded = await second.load();
		expect(loaded.map((i) => i.status)).toEqual(["queued", "queued"]);
		second.kick();
		await second.idle();
		expect(resumedPaths).toEqual([clip(1).path, clip(2).path]);
		expect(second.list().every((i) => i.status === "done")).toBe(true);
	});

	it("pausing (sleep) puts the clip back in line without counting a failed attempt", async () => {
		const dir = tempDir();
		dirs.push(dir);
		let calls = 0;
		const q = queue(join(dir, "uploads.json"), (_req, _p, signal) => {
			calls += 1;
			if (calls > 1) return Promise.resolve({ videoId: "vid_1" });
			return new Promise((_resolve, reject) => {
				signal.addEventListener("abort", () => reject(new UploadFailure("paused", "retry")));
			});
		});
		await q.load();
		await q.enqueue([clip(1)]);
		await new Promise((r) => setTimeout(r, 20));
		q.pause();
		await q.idle();
		expect(q.list()[0]).toMatchObject({ status: "queued", attempts: 0 });
		q.resume();
		await q.idle();
		expect(q.list()[0]).toMatchObject({ status: "done", videoId: "vid_1" });
	});

	it("retries with backoff, then fails; retry() puts failed clips back", async () => {
		const dir = tempDir();
		dirs.push(dir);
		let fail = true;
		let t = 1000;
		const q = queue(
			join(dir, "uploads.json"),
			async () => {
				if (fail) throw new UploadFailure("HTTP 503", "retry");
				return { videoId: "vid_1" };
			},
			async () => new Map(),
			{ retryDelaysMs: [0, 0], now: () => t++ },
		);
		await q.load();
		await q.enqueue([clip(1)]);
		await q.idle();
		expect(q.list()[0]).toMatchObject({ status: "failed", attempts: 3, message: "HTTP 503" });
		fail = false;
		await q.retry("off_1");
		await q.idle();
		expect(q.list()[0]).toMatchObject({ status: "done" });
	});

	it("stops at a blocking problem (no CLI, not signed in) instead of failing every clip", async () => {
		const dir = tempDir();
		dirs.push(dir);
		let calls = 0;
		const q = queue(join(dir, "uploads.json"), async () => {
			calls += 1;
			throw new UploadFailure("not signed in", "blocked");
		});
		await q.load();
		await q.enqueue([clip(1), clip(2)]);
		await q.idle();
		expect(calls).toBe(1);
		expect(q.list().map((i) => i.status)).toEqual(["blocked", "queued"]);
		// After a restart blocked clips are tried again (the CLI may be set up by then).
		const again = queue(join(dir, "uploads.json"), async () => ({ videoId: "v" }));
		expect((await again.load()).map((i) => i.status)).toEqual(["queued", "queued"]);
	});
});
