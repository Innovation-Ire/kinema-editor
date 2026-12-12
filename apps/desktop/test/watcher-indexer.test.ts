import { mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ApiCaller, LinkedFile } from "../src/host/types.ts";
import { IndexStore } from "../src/host/watcher/index-store.ts";
import { type LocalVideoInfo, WorkspaceIndexer } from "../src/host/watcher/indexer.ts";

// ---------------------------------------------------------------------------
// A fake Kinema API: the endpoints the indexer uses, with the real rules that
// matter here (version numbering, variant uniqueness, reorder, upload states).

type FakeFolder = { id: string; name: string; parentId: string | null };
type FakeVideo = {
	id: string;
	folderId: string;
	kind: "cut" | "raw";
	title: string;
	description: string | null;
	stackId: string;
	versionNumber: number;
	variant: string | null;
	status: "uploading" | "processing" | "ready";
	sourceReady: boolean;
	createdSeq: number;
};
type FakeUpload = { uploadId: string; videoId: string; sizeBytes: number; partCount: number };

const PART = 64 * 1024 ** 2;

class FakeKinema {
	folders = new Map<string, FakeFolder>();
	videos = new Map<string, FakeVideo>();
	uploads = new Map<string, FakeUpload>();
	linked = new Map<string, LinkedFile>();
	calls: { method: string; path: string; body?: unknown }[] = [];
	failTitles = new Set<string>();
	private seq = 0;

	api: ApiCaller = async <T>(method: string, path: string, body?: unknown) => {
		this.calls.push({ method, path, body });
		const res = this.handle(method, path, (body ?? {}) as Record<string, unknown>);
		return res as { status: number; data: T };
	};

	linkUpload = (uploadId: string, file: LinkedFile) => {
		this.linked.set(uploadId, file);
	};

	private id(prefix: string) {
		this.seq++;
		return `${prefix}_${this.seq}`;
	}

	private err(status: number, code: string) {
		return { status, data: { error: { code, message: code } } };
	}

	private view(v: FakeVideo) {
		return {
			id: v.id,
			versionNumber: v.versionNumber,
			variant: v.variant,
			stackId: v.stackId,
			title: v.title,
		};
	}

	stack(stackId: string) {
		return [...this.videos.values()].filter((v) => v.stackId === stackId);
	}

	groups(stackId: string) {
		const byNumber = new Map<number, FakeVideo[]>();
		for (const v of this.stack(stackId).sort((a, b) => a.createdSeq - b.createdSeq)) {
			byNumber.set(v.versionNumber, [...(byNumber.get(v.versionNumber) ?? []), v]);
		}
		return [...byNumber.entries()]
			.sort(([a], [b]) => a - b)
			.map(([versionNumber, variants]) => ({
				versionNumber,
				pickedId: null,
				variants: variants.map((v) => this.view(v)),
			}));
	}

	private newVideo(
		base: Omit<FakeVideo, "id" | "status" | "sourceReady" | "createdSeq" | "stackId"> & { stackId?: string },
	) {
		const id = this.id("v");
		const video: FakeVideo = {
			...base,
			id,
			stackId: base.stackId ?? id,
			status: "uploading",
			sourceReady: false,
			createdSeq: this.seq,
		};
		this.videos.set(id, video);
		return { status: 201, data: { video: this.view(video) } };
	}

	private handle(
		method: string,
		path: string,
		body: Record<string, unknown>,
	): { status: number; data: unknown } {
		const folderMatch = path.match(/^\/folders\/([^/]+)$/);
		const videoMatch = path.match(/^\/videos\/([^/]+)(\/.*)?$/);
		const uploadMatch = path.match(/^\/uploads\/([^/]+)\/(parts|complete)$/);
		if (method === "POST" && path === "/folders") {
			const parentId = (body.parentId as string | undefined) ?? null;
			if (parentId && !this.folders.has(parentId)) return this.err(400, "invalid_parent");
			const folder = { id: this.id("f"), name: String(body.name), parentId };
			this.folders.set(folder.id, folder);
			return { status: 201, data: { folder } };
		}
		if (method === "GET" && folderMatch) {
			const folder = this.folders.get(decodeURIComponent(folderMatch[1] as string));
			return folder ? { status: 200, data: { folder } } : this.err(404, "not_found");
		}
		if (method === "POST" && path === "/videos") {
			if (!this.folders.has(String(body.folderId))) return this.err(404, "not_found");
			if (this.failTitles.has(String(body.title))) return this.err(500, "internal");
			return this.newVideo({
				folderId: String(body.folderId),
				kind: body.kind as "cut" | "raw",
				title: String(body.title),
				description: (body.description as string | undefined) ?? null,
				versionNumber: 1,
				variant: (body.variant as string | undefined) ?? null,
			});
		}
		if (videoMatch) {
			const video = this.videos.get(decodeURIComponent(videoMatch[1] as string));
			const rest = videoMatch[2] ?? "";
			if (!video) return this.err(404, "not_found");
			if (method === "GET" && rest === "") return { status: 200, data: { video: this.view(video) } };
			if (method === "POST" && rest === "/versions") {
				if (video.kind !== "cut") return this.err(400, "invalid_version");
				if (this.failTitles.has(String(body.title))) return this.err(500, "internal");
				const max = Math.max(...this.stack(video.stackId).map((v) => v.versionNumber));
				return this.newVideo({
					folderId: video.folderId,
					kind: "cut",
					title: String(body.title ?? video.title),
					description: null,
					versionNumber: max + 1,
					variant: (body.variant as string | undefined) ?? null,
					stackId: video.stackId,
				});
			}
			if (method === "POST" && rest === "/variants") {
				if (video.kind !== "cut") return this.err(400, "invalid_version");
				const label = String(body.variant);
				const clash = this.stack(video.stackId).some(
					(v) => v.versionNumber === video.versionNumber && v.variant === label,
				);
				if (clash) return this.err(409, "variant_exists");
				return this.newVideo({
					folderId: video.folderId,
					kind: "cut",
					title: String(body.title ?? video.title),
					description: null,
					versionNumber: video.versionNumber,
					variant: label,
					stackId: video.stackId,
				});
			}
			if (method === "GET" && rest === "/versions") {
				return { status: 200, data: { data: this.groups(video.stackId), nextCursor: null } };
			}
			if (method === "PATCH" && rest === "/versions") {
				const order = body.order as string[];
				const stack = this.stack(video.stackId);
				const numbers = order.map((id) => stack.find((v) => v.id === id)?.versionNumber);
				const count = new Set(stack.map((v) => v.versionNumber)).size;
				if (
					numbers.some((n) => n === undefined) ||
					new Set(numbers).size !== numbers.length ||
					numbers.length !== count
				) {
					return this.err(400, "invalid_order");
				}
				const mapping = new Map(numbers.map((n, i) => [n as number, i + 1]));
				for (const v of stack) v.versionNumber = mapping.get(v.versionNumber) as number;
				return { status: 200, data: { data: this.groups(video.stackId), nextCursor: null } };
			}
			if (method === "POST" && rest === "/files/source/uploads") {
				if (video.sourceReady) return this.err(409, "file_exists");
				const sizeBytes = Number(body.sizeBytes);
				if (!(sizeBytes > 0)) return this.err(400, "invalid_body");
				const upload = {
					uploadId: this.id("up"),
					videoId: video.id,
					sizeBytes,
					partCount: Math.ceil(sizeBytes / PART),
				};
				this.uploads.set(upload.uploadId, upload);
				return {
					status: 201,
					data: { upload: { ...upload, partSizeBytes: PART, role: "source", key: "k" } },
				};
			}
		}
		if (uploadMatch) {
			const uploadId = decodeURIComponent(uploadMatch[1] as string);
			const upload = this.uploads.get(uploadId);
			if (!upload) return this.err(404, "not_found");
			const linked = this.linked.get(uploadId);
			if (method === "GET" && uploadMatch[2] === "parts") {
				if (!linked) return { status: 200, data: { data: [], nextCursor: null } };
				const parts = Array.from({ length: upload.partCount }, (_, i) => ({
					partNumber: i + 1,
					etag: `"etag-${uploadId}-${i + 1}"`,
					sizeBytes: i + 1 < upload.partCount ? PART : upload.sizeBytes - PART * i,
				}));
				return { status: 200, data: { data: parts, nextCursor: null } };
			}
			if (method === "POST" && uploadMatch[2] === "complete") {
				const parts = body.parts as { partNumber: number; etag: string }[];
				if (!linked || parts.length !== upload.partCount) return this.err(400, "incomplete_upload");
				if (parts.some((p) => p.etag !== `"etag-${uploadId}-${p.partNumber}"`))
					return this.err(400, "etag_mismatch");
				const video = this.videos.get(upload.videoId) as FakeVideo;
				video.sourceReady = true;
				video.status = "processing";
				this.uploads.delete(uploadId);
				return { status: 200, data: { video: this.view(video) } };
			}
		}
		return this.err(404, "no_route");
	}

	/** Videos created (POST /videos, versions, variants). */
	creates() {
		return this.calls.filter(
			(c) => c.method === "POST" && (c.path === "/videos" || /\/(versions|variants)$/.test(c.path)),
		);
	}

	byTitle(title: string) {
		return [...this.videos.values()].filter((v) => v.title === title);
	}

	one(title: string): FakeVideo {
		const found = this.byTitle(title);
		expect(found, `one video titled ${title}`).toHaveLength(1);
		return found[0] as FakeVideo;
	}
}

// ---------------------------------------------------------------------------

describe("WorkspaceIndexer", () => {
	const cleanup: (() => Promise<void>)[] = [];
	afterEach(async () => {
		for (const fn of cleanup.splice(0).reverse()) await fn();
	});

	async function setup() {
		const base = await mkdtemp(join(tmpdir(), "kinema-index-"));
		const root = join(base, "film");
		const dataDir = join(base, "data");
		await mkdir(join(root, "raws"), { recursive: true });
		await mkdir(join(root, "output"), { recursive: true });
		const kinema = new FakeKinema();
		const logs: { level: string; message: string; extra?: unknown }[] = [];
		const indexers: WorkspaceIndexer[] = [];
		const makeIndexer = () => {
			const indexer = new WorkspaceIndexer({
				dataDir,
				api: kinema.api,
				linkUpload: kinema.linkUpload,
				probeSize: async () => ({ width: 1920, height: 1080 }),
				log: (level, message, extra) => logs.push({ level, message, extra }),
				scannerOptions: {
					stabilityMs: 40,
					settleIntervalMs: 15,
					debounceMs: 15,
					rescanIntervalMs: 0,
					watch: false,
				},
				retryMs: 60_000,
			});
			indexers.push(indexer);
			return indexer;
		};
		const workspace = { id: "ws_film", root, name: "Film" };
		cleanup.push(async () => {
			for (const indexer of indexers) await indexer.closeAll().catch(() => {});
			await rm(base, { recursive: true, force: true });
		});
		const write = async (rel: string, content = `bytes of ${rel}`) => {
			await mkdir(join(root, rel, ".."), { recursive: true });
			await writeFile(join(root, rel), content);
		};
		return { root, dataDir, kinema, logs, makeIndexer, workspace, write };
	}

	it("creates the workspace folders and indexes raw clips", async () => {
		const { kinema, makeIndexer, workspace, write, root } = await setup();
		await write("raws/A001_C001.MP4");
		await write("raws/day2/A002_C003.mov");
		const indexer = makeIndexer();
		const summary = await indexer.open(workspace);
		expect(summary).toMatchObject({ id: "ws_film", name: "Film", watching: true, configError: null });
		expect(summary.configPath).toBe(join(root, ".kinema", "workspace.json"));
		await indexer.whenIdle("ws_film");

		const top = [...kinema.folders.values()].find((f) => f.parentId === null);
		expect(top?.name).toBe("Film");
		const children = [...kinema.folders.values()].filter((f) => f.parentId === top?.id).map((f) => f.name);
		expect(children.sort()).toEqual(["output", "raws"]);
		const rawsFolder = [...kinema.folders.values()].find((f) => f.name === "raws");

		const a = kinema.one("A001_C001");
		const b = kinema.one("A002_C003");
		for (const v of [a, b]) {
			expect(v).toMatchObject({
				kind: "raw",
				folderId: rawsFolder?.id,
				status: "processing",
				sourceReady: true,
			});
		}
		// The multipart flow with the file on disk linked to the upload.
		const linked = [...kinema.linked.values()].map((f) => f.path).sort();
		expect(linked).toEqual([join(root, "raws/A001_C001.MP4"), join(root, "raws/day2/A002_C003.mov")]);
		const start = kinema.calls.find((c) => c.path === `/videos/${a.id}/files/source/uploads`);
		expect(start?.body).toEqual({
			filename: "A001_C001.MP4",
			contentType: "video/mp4",
			sizeBytes: "bytes of raws/A001_C001.MP4".length,
			width: 1920,
			height: 1080,
		});

		const info = indexer.lookupVideo(a.id);
		expect(info).toMatchObject({
			videoId: a.id,
			workspaceId: "ws_film",
			relPath: "raws/A001_C001.MP4",
			absPath: join(root, "raws/A001_C001.MP4"),
			kind: "raw",
			stack: null,
			version: null,
			missing: false,
		});
		expect(indexer.lookupPath(join(root, "raws/day2/A002_C003.mov"))?.videoId).toBe(b.id);
		expect(indexer.lookupPath(join(root, "raws/nope.mov"))).toBeNull();
		expect(indexer.list()).toMatchObject([
			{ id: "ws_film", videoCount: 2, missingCount: 0, pendingCount: 0 },
		]);
	});

	it("final_1 then final_2 become two versions of one stack", async () => {
		const { kinema, makeIndexer, workspace, write } = await setup();
		const indexer = makeIndexer();
		const seen: LocalVideoInfo[] = [];
		indexer.onIndexed((info) => seen.push(info));
		await indexer.open(workspace);
		await write("output/final_1.mp4");
		await indexer.whenIdle();
		await write("output/final_2.mp4");
		await indexer.whenIdle();

		const v1 = kinema.one("final_1");
		const v2 = kinema.one("final_2");
		expect(v2.stackId).toBe(v1.stackId);
		expect([v1.versionNumber, v2.versionNumber]).toEqual([1, 2]);
		expect(kinema.calls.some((c) => c.path === `/videos/${v1.id}/versions` && c.method === "POST")).toBe(
			true,
		);
		expect(kinema.calls.some((c) => c.method === "PATCH")).toBe(false);
		expect(seen.map((i) => [i.relPath, i.stack, i.version])).toEqual([
			["output/final_1.mp4", "final", 1],
			["output/final_2.mp4", "final", 2],
		]);
	});

	it("suffixed renders become variants of their version", async () => {
		const { kinema, makeIndexer, workspace, write } = await setup();
		await write("output/final_2.mp4");
		await write("output/final_3_steel_blue.mov");
		await write("output/final_3_warm.mp4");
		const indexer = makeIndexer();
		await indexer.open(workspace);
		await indexer.whenIdle();

		const v2 = kinema.one("final_2");
		const steel = kinema.one("final_3_steel_blue");
		const warm = kinema.one("final_3_warm");
		expect(steel).toMatchObject({ stackId: v2.stackId, versionNumber: 2, variant: "Steel blue" });
		expect(warm).toMatchObject({ stackId: v2.stackId, versionNumber: 2, variant: "Warm" });
		expect(indexer.lookupVideo(warm.id)).toMatchObject({ stack: "final", version: 3, variant: "Warm" });

		// A bare render joining a version that has labelled variants gets the unlabelled label.
		await write("output/final_3.mp4");
		await indexer.whenIdle();
		expect(kinema.one("final_3")).toMatchObject({
			versionNumber: 2,
			variant: "Original",
			stackId: v2.stackId,
		});

		// A different file claiming the same slot is labelled by its stem.
		await write("output/final_3_warm.mov", "another warm");
		await indexer.whenIdle();
		expect(
			kinema
				.byTitle("final_3_warm")
				.map((v) => v.variant)
				.sort(),
		).toEqual(["Warm", "final_3_warm"]);
	});

	it("reorders the stack when a lower number arrives after a higher one", async () => {
		const { kinema, makeIndexer, workspace, write } = await setup();
		const indexer = makeIndexer();
		await indexer.open(workspace);
		await write("output/final_2.mp4");
		await write("output/final_5.mp4");
		await indexer.whenIdle();
		await write("output/final_1.mp4");
		await indexer.whenIdle();
		await write("output/final_3_warm.mp4");
		await indexer.whenIdle();

		const numbers = ["final_1", "final_2", "final_3_warm", "final_5"].map((t) => kinema.one(t).versionNumber);
		expect(numbers).toEqual([1, 2, 3, 4]);
		expect(kinema.one("final_3_warm").variant).toBe("Warm");
		expect(kinema.calls.filter((c) => c.method === "PATCH")).toHaveLength(2);
	});

	it("keeps stacks apart per subfolder and per name", async () => {
		const { kinema, makeIndexer, workspace, write } = await setup();
		await write("output/final_1.mp4");
		await write("output/teasers/final_1.mp4", "teaser bytes");
		await write("output/teaser_v1.mp4");
		const indexer = makeIndexer();
		await indexer.open(workspace);
		await indexer.whenIdle();
		const stacks = new Set([...kinema.videos.values()].map((v) => v.stackId));
		expect(stacks.size).toBe(3);
		expect(indexer.lookupPath(join(workspace.root, "output/teasers/final_1.mp4"))?.stack).toBe(
			"teasers/final",
		);
	});

	it("doesn't duplicate anything when reopened after a restart", async () => {
		const { kinema, makeIndexer, workspace, write, root } = await setup();
		await write("raws/A001.mov");
		await write("output/final_1.mp4");
		await write("output/final_2_warm.mp4");
		const first = makeIndexer();
		await first.open(workspace);
		await first.whenIdle();
		await first.closeAll();
		const before = {
			videos: kinema.videos.size,
			folders: kinema.folders.size,
			creates: kinema.creates().length,
		};

		// A touch while closed: same bytes, new mtime.
		await utimes(join(root, "raws/A001.mov"), new Date(), new Date(Date.now() + 5000));
		const second = makeIndexer();
		const summary = await second.open(workspace);
		await second.whenIdle();
		expect({
			videos: kinema.videos.size,
			folders: kinema.folders.size,
			creates: kinema.creates().length,
		}).toEqual(before);
		expect(summary.folderId).toBe([...kinema.folders.values()].find((f) => f.parentId === null)?.id);
		expect(second.list()).toMatchObject([{ videoCount: 3, missingCount: 0 }]);
		// Each video was verified to still exist.
		const gets = kinema.calls.filter((c) => c.method === "GET" && /^\/videos\/v_\d+$/.test(c.path));
		expect(gets.length).toBeGreaterThanOrEqual(3);
		// Opening again while open is idempotent.
		await second.open(workspace);
		expect(kinema.folders.size).toBe(before.folders);
	});

	it("re-creates deleted folders and videos when reopened", async () => {
		const { kinema, makeIndexer, workspace, write } = await setup();
		await write("raws/A001.mov");
		const first = makeIndexer();
		await first.open(workspace);
		await first.whenIdle();
		await first.closeAll();
		// Someone deletes the raws folder (and its videos) in Kinema.
		const raws = [...kinema.folders.values()].find((f) => f.name === "raws") as { id: string };
		kinema.folders.delete(raws.id);
		for (const v of [...kinema.videos.values()]) if (v.folderId === raws.id) kinema.videos.delete(v.id);

		const second = makeIndexer();
		await second.open(workspace);
		await second.whenIdle();
		const newRaws = [...kinema.folders.values()].find((f) => f.name === "raws");
		expect(newRaws?.id).not.toBe(raws.id);
		expect(kinema.one("A001")).toMatchObject({ folderId: newRaws?.id, sourceReady: true });
	});

	it("a removed file marks its video missing; it comes back unchanged", async () => {
		const { kinema, makeIndexer, workspace, write, root } = await setup();
		await write("output/final_1.mp4");
		const indexer = makeIndexer();
		const seen: LocalVideoInfo[] = [];
		indexer.onIndexed((info) => seen.push(info));
		await indexer.open(workspace);
		await indexer.whenIdle();
		const v1 = kinema.one("final_1");

		await rename(join(root, "output/final_1.mp4"), join(root, "final_1.mp4.bak"));
		await indexer.whenIdle();
		expect(indexer.lookupVideo(v1.id)?.missing).toBe(true);
		expect(indexer.list()[0]).toMatchObject({ videoCount: 0, missingCount: 1 });
		expect(kinema.videos.has(v1.id)).toBe(true);
		expect(seen.at(-1)).toMatchObject({ videoId: v1.id, missing: true });

		await rename(join(root, "final_1.mp4.bak"), join(root, "output/final_1.mp4"));
		await indexer.whenIdle();
		expect(indexer.lookupVideo(v1.id)?.missing).toBe(false);
		expect(seen.at(-1)).toMatchObject({ videoId: v1.id, missing: false });
		expect(kinema.creates()).toHaveLength(1);
	});

	it("a moved raw clip keeps its video", async () => {
		const { kinema, makeIndexer, workspace, write, root } = await setup();
		await write("raws/A001.mov");
		const indexer = makeIndexer();
		await indexer.open(workspace);
		await indexer.whenIdle();
		const video = kinema.one("A001");
		await mkdir(join(root, "raws/day1"));
		await rename(join(root, "raws/A001.mov"), join(root, "raws/day1/A001.mov"));
		await indexer.whenIdle();
		expect(kinema.creates()).toHaveLength(1);
		expect(indexer.lookupVideo(video.id)).toMatchObject({ relPath: "raws/day1/A001.mov", missing: false });
	});

	it("changed content: a new version for cuts, a replacement raw video for raws", async () => {
		const { kinema, makeIndexer, workspace, write } = await setup();
		await write("output/final_1.mp4");
		await write("output/final_2.mp4");
		await write("raws/A001.mov");
		const indexer = makeIndexer();
		await indexer.open(workspace);
		await indexer.whenIdle();
		const old1 = kinema.one("final_1");
		const oldRaw = kinema.one("A001");

		await write("output/final_1.mp4", "a re-render of final 1");
		await write("raws/A001.mov", "different footage");
		await indexer.whenIdle();

		const ones = kinema.byTitle("final_1");
		expect(ones).toHaveLength(2);
		const new1 = ones.find((v) => v.id !== old1.id) as FakeVideo;
		// v1, its re-render, then final_2.
		expect([old1.versionNumber, new1.versionNumber, kinema.one("final_2").versionNumber]).toEqual([1, 2, 3]);
		expect(indexer.lookupVideo(old1.id)?.missing).toBe(true);
		expect(indexer.lookupPath(join(workspace.root, "output/final_1.mp4"))?.videoId).toBe(new1.id);

		const raws = kinema.byTitle("A001");
		expect(raws).toHaveLength(2);
		const newRaw = raws.find((v) => v.id !== oldRaw.id) as FakeVideo;
		expect(newRaw.description).toContain(`Replaces ${oldRaw.id}`);
		expect(indexer.lookupVideo(oldRaw.id)?.missing).toBe(true);
		expect(indexer.lookupVideo(newRaw.id)?.missing).toBe(false);
	});

	it("an error on one file is recorded and doesn't stop the others", async () => {
		const { kinema, makeIndexer, workspace, write, dataDir } = await setup();
		kinema.failTitles.add("A002");
		await write("raws/A001.mov");
		await write("raws/A002.mov");
		await write("raws/A003.mov");
		await write("raws/empty.mov", "");
		const indexer = makeIndexer();
		await indexer.open(workspace);
		await indexer.whenIdle();
		expect(kinema.byTitle("A001")).toHaveLength(1);
		expect(kinema.byTitle("A003")).toHaveLength(1);
		expect(kinema.byTitle("A002")).toHaveLength(0);
		expect(kinema.byTitle("empty")).toHaveLength(0);

		const store = new IndexStore(dataDir);
		try {
			expect(store.getFile("ws_film", "raws/A002.mov")?.error).toMatch(/POST \/videos failed: 500/);
			expect(store.getFile("ws_film", "raws/empty.mov")?.error).toBe("The file is empty.");
			expect(store.getFile("ws_film", "raws/A001.mov")).toMatchObject({ error: null, missing: false });
		} finally {
			store.close();
		}
	});

	it("an invalid config is reported, left alone, and the defaults apply", async () => {
		const { makeIndexer, workspace, write, root, kinema } = await setup();
		await mkdir(join(root, ".kinema"));
		await writeFile(join(root, ".kinema/workspace.json"), "{ broken");
		await write("raws/A001.mov");
		const indexer = makeIndexer();
		const summary = await indexer.open(workspace);
		expect(summary.configError).toMatch(/isn't valid JSON/);
		await indexer.whenIdle();
		expect(kinema.byTitle("A001")).toHaveLength(1);
		expect(await readFile(join(root, ".kinema/workspace.json"), "utf8")).toBe("{ broken");
	});

	it("close stops watching but keeps the index", async () => {
		const { kinema, makeIndexer, workspace, write } = await setup();
		await write("raws/A001.mov");
		const indexer = makeIndexer();
		await indexer.open(workspace);
		await indexer.whenIdle();
		await indexer.close("ws_film");
		await write("raws/A002.mov");
		await indexer.whenIdle();
		expect(kinema.byTitle("A002")).toHaveLength(0);
		expect(indexer.list()).toMatchObject([{ id: "ws_film", watching: false, videoCount: 1 }]);
		expect(indexer.lookupVideo(kinema.one("A001").id)?.missing).toBe(false);
	});

	it("rejects a workspace folder that doesn't exist", async () => {
		const { makeIndexer, root } = await setup();
		const indexer = makeIndexer();
		await expect(indexer.open({ id: "ws_gone", root: join(root, "nope"), name: "Gone" })).rejects.toThrow(
			/not found/,
		);
	});
});
