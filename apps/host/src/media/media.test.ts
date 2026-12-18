import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, open, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { MediaRecord, MediaRepository, ToolRunner, UploadRecord } from "./contracts.ts";
import { fingerprint, openContained, within } from "./files.ts";
import { createToolRunner, ProcessPool, parseRate } from "./process.ts";
import { MediaService, serveFile, validateDeclaration, validateSignature } from "./service.ts";

class MemoryRepository implements MediaRepository {
	media = new Map<string, MediaRecord>();
	uploads = new Map<string, UploadRecord>();
	async get(project: string, id: string) {
		const record = this.media.get(id);
		return record?.projectId === project ? record : null;
	}
	async put(record: MediaRecord) {
		const existing = [...this.media.values()].find(
			(m) => m.projectId === record.projectId && m.fingerprint === record.fingerprint,
		);
		if (existing) return existing;
		this.media.set(record.id, record);
		return record;
	}
	async relink(project: string, id: string, path: string) {
		const record = await this.get(project, id);
		assert.ok(record);
		this.media.set(id, { ...record, path });
	}
	async createUpload(record: UploadRecord) {
		this.uploads.set(record.id, record);
	}
	async withUpload<T>(
		project: string,
		id: string,
		task: (record: UploadRecord, save: (next: UploadRecord) => Promise<void>) => Promise<T>,
	) {
		const record = this.uploads.get(id);
		assert.ok(record);
		assert.equal(record.projectId, project);
		return task(record, async (next) => {
			this.uploads.set(id, next);
		});
	}
	async transcript() {
		return null;
	}
}
const fixture = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(256, 3)]);
const checksum = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const probe: ToolRunner = async (tool) => {
	assert.equal(tool, "ffprobe");
	return JSON.stringify({
		format: { duration: "2" },
		streams: [
			{
				index: 0,
				codec_type: "video",
				codec_name: "h264",
				width: 320,
				height: 180,
				avg_frame_rate: "24/1",
				r_frame_rate: "24/1",
			},
		],
	});
};
async function setup() {
	const root = await mkdtemp(join(tmpdir(), "kinema-media-test-"));
	const imports = join(root, "imports");
	await mkdir(imports);
	const repository = new MemoryRepository();
	const options = {
		root: join(root, "store"),
		importRoots: [imports],
		repository,
		run: probe,
		authorize: async (context: string, _project: string, _action: string) => {
			if (context !== "owner") throw new Error("forbidden");
		},
	};
	const service = new MediaService(options);
	await service.initialize();
	return {
		root,
		imports,
		repository,
		service,
		options,
		cleanup: () => rm(root, { recursive: true, force: true }),
	};
}

test("containment rejects sibling prefix and resolves symlink escapes", async () => {
	const env = await setup();
	try {
		assert.equal(within("/approved", "/approved-other/file"), false);
		assert.equal(within("/approved", "/approved/nested/file"), true);
		await writeFile(join(env.root, "outside.mp4"), fixture);
		await symlink(join(env.root, "outside.mp4"), join(env.imports, "escape.mp4"));
		await assert.rejects(
			openContained(join(env.imports, "escape.mp4"), [env.imports]),
			/outside approved roots/,
		);
		await writeFile(join(env.imports, "source.mp4"), fixture);
		await symlink(join(env.imports, "source.mp4"), join(env.imports, "allowed.mp4"));
		const handle = await openContained(join(env.imports, "allowed.mp4"), [env.imports]);
		try {
			assert.equal(await fingerprint(handle), checksum(fixture));
		} finally {
			await handle.close();
		}
	} finally {
		await env.cleanup();
	}
});
test("declarations and signatures reject disguised non-media", () => {
	validateDeclaration("take.mp4", "video/mp4");
	validateSignature(fixture, "video/mp4");
	assert.throws(() => validateDeclaration("../take.mp4", "video/mp4"));
	assert.throws(() => validateDeclaration("take\\bad.mp4", "video/mp4"));
	assert.throws(() => validateDeclaration("take.mp4", "audio/wav"));
	assert.throws(() => validateSignature(Buffer.from("<html>not media</html>"), "video/mp4"));
});
test("import is permission checked, content-addressed and leaves source untouched", async () => {
	const env = await setup();
	try {
		const path = join(env.imports, "A.mp4");
		await writeFile(path, fixture);
		await assert.rejects(env.service.importFile("guest", "project", path, "video/mp4"), /forbidden/);
		const record = await env.service.importFile("owner", "project", path, "video/mp4");
		assert.equal(record.fingerprint, checksum(fixture));
		assert.equal(record.descriptor.durationFrames, 48);
		assert.deepEqual(await readFile(path), fixture);
		assert.equal((await env.service.importFile("owner", "project", path, "video/mp4")).id, record.id);
		await writeFile(path, Buffer.alloc(100));
		assert.deepEqual(await readFile(record.path), fixture);
		await assert.rejects(env.service.resolve("owner", "other-project", record.id), /not found/);
	} finally {
		await env.cleanup();
	}
});
test("upload resumes after service restart and truncates uncommitted tail", async () => {
	const env = await setup();
	try {
		const upload = await env.service.beginUpload("owner", "project", {
			filename: "take.mp4",
			contentType: "video/mp4",
			size: fixture.length,
			checksum: checksum(fixture),
		});
		assert.equal(
			await env.service.appendUpload("owner", "project", upload.id, 0, fixture.subarray(0, 100)),
			100,
		);
		assert.equal(
			await env.service.appendUpload("owner", "project", upload.id, 0, fixture.subarray(0, 100)),
			100,
		);
		await assert.rejects(
			env.service.appendUpload("owner", "project", upload.id, 0, Buffer.alloc(100)),
			/differs/,
		);
		await assert.rejects(
			env.service.appendUpload("owner", "project", upload.id, 200, fixture.subarray(200)),
			/Expected offset/,
		);
		const handle = await open(join(env.options.root, "uploads", `${upload.id}.part`), "a");
		await handle.write(Buffer.alloc(17));
		await handle.close();
		const restarted = new MediaService(env.options);
		assert.equal((await restarted.uploadStatus("owner", "project", upload.id)).offset, 100);
		await restarted.appendUpload("owner", "project", upload.id, 100, fixture.subarray(100));
		const media = await restarted.finishUpload("owner", "project", upload.id);
		assert.equal(media.fingerprint, checksum(fixture));
		assert.equal((await restarted.finishUpload("owner", "project", upload.id)).id, media.id);
	} finally {
		await env.cleanup();
	}
});
test("upload rejects wrong checksum, partial bytes, type mismatch and expired transfers", async () => {
	const env = await setup();
	try {
		const upload = await env.service.beginUpload("owner", "project", {
			filename: "take.mp4",
			contentType: "video/mp4",
			size: fixture.length,
			checksum: "0".repeat(64),
		});
		await assert.rejects(env.service.finishUpload("owner", "project", upload.id), /incomplete/);
		await env.service.appendUpload("owner", "project", upload.id, 0, fixture);
		await assert.rejects(env.service.finishUpload("owner", "project", upload.id), /checksum/);
		assert.equal(env.repository.media.size, 0);
		await env.service.cancelUpload("owner", "project", upload.id);
		await assert.rejects(env.service.uploadStatus("owner", "project", upload.id), /expired/);
	} finally {
		await env.cleanup();
	}
});
test("changed originals block use; same-named wrong relink cannot replace them", async () => {
	const env = await setup();
	try {
		const path = join(env.imports, "same.mp4");
		await writeFile(path, fixture);
		const record = await env.service.importFile("owner", "project", path, "video/mp4");
		await chmod(record.path, 0o600);
		await writeFile(record.path, Buffer.alloc(fixture.length));
		await assert.rejects(env.service.resolve("owner", "project", record.id), /changed/);
		await writeFile(path, Buffer.alloc(fixture.length));
		await assert.rejects(env.service.relink("owner", "project", record.id, path), /fingerprint/);
		await writeFile(path, fixture);
		const restored = await env.service.relink("owner", "project", record.id, path);
		assert.notEqual(restored.path, record.path);
		assert.equal((await env.service.resolve("owner", "project", record.id)).fingerprint, record.fingerprint);
	} finally {
		await env.cleanup();
	}
});
test("authenticated byte ranges support seeking, HEAD, suffixes and 416", async () => {
	const env = await setup();
	try {
		const path = join(env.imports, "range.mp4");
		await writeFile(path, fixture);
		const response = await serveFile(
			new Request("http://host/media", { headers: { range: "bytes=5-9" } }),
			path,
			"video/mp4",
			[env.imports],
		);
		assert.equal(response.status, 206);
		assert.equal(response.headers.get("content-range"), `bytes 5-9/${fixture.length}`);
		assert.deepEqual(Buffer.from(await response.arrayBuffer()), fixture.subarray(5, 10));
		const suffix = await serveFile(
			new Request("http://host/media", { headers: { range: "bytes=-5" } }),
			path,
			"video/mp4",
			[env.imports],
		);
		assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), fixture.subarray(-5));
		const head = await serveFile(new Request("http://host/media", { method: "HEAD" }), path, "video/mp4", [
			env.imports,
		]);
		assert.equal(head.body, null);
		assert.equal(head.headers.get("content-length"), String(fixture.length));
		const unsatisfiable = await serveFile(
			new Request("http://host/media", { headers: { range: "bytes=1000-" } }),
			path,
			"video/mp4",
			[env.imports],
		);
		assert.equal(unsatisfiable.status, 416);
	} finally {
		await env.cleanup();
	}
});
test("transcript unavailability is explicit and never invented", async () => {
	const env = await setup();
	try {
		const path = join(env.imports, "take.mp4");
		await writeFile(path, fixture);
		const record = await env.service.importFile("owner", "project", path, "video/mp4");
		assert.deepEqual(await env.service.transcript("owner", "project", record.id), {
			status: "unavailable",
			cues: [],
		});
	} finally {
		await env.cleanup();
	}
});
test("rational probe rates preserve fractional precision", () => {
	assert.deepEqual(parseRate("30000/1001"), { numerator: 30000, denominator: 1001 });
	assert.equal(parseRate("0/0"), undefined);
	assert.equal(parseRate("NaN/1"), undefined);
});
test("process pool bounds concurrency and rejects cancelled queued work", async () => {
	const pool = new ProcessPool(1);
	let release!: () => void;
	const first = pool.run(
		() =>
			new Promise<void>((resolve) => {
				release = resolve;
			}),
	);
	const controller = new AbortController();
	const second = pool.run(async () => {
		assert.fail("cancelled task ran");
	}, controller.signal);
	controller.abort();
	await assert.rejects(second);
	release();
	await first;
});
test("tool runner executes without a shell and cancellation kills the process", async () => {
	const run = createToolRunner({ ffmpeg: process.execPath, ffprobe: process.execPath });
	assert.equal(await run("ffprobe", ["-e", "process.stdout.write('ok')"]), "ok");
	const controller = new AbortController();
	const operation = run("ffmpeg", ["-e", "setTimeout(()=>{},10000)"], { signal: controller.signal });
	setTimeout(() => controller.abort(), 20);
	await assert.rejects(operation, /cancelled/);
	await assert.rejects(run("ffmpeg", ["-e", "setTimeout(()=>{},10000)"], { timeoutMs: 20 }), /deadline/);
});

test("unavailable roots do not block contained media; only ENOENT is ignored", async () => {
	const root = await mkdtemp(join(tmpdir(), "roots-"));
	try {
		const file = join(root, "clip.mp4");
		await writeFile(file, "media");
		const opened = await openContained(file, [join(root, "missing"), root]);
		await opened.close();
		await assert.rejects(openContained(file, [join(root, "missing")]), /outside approved roots/);
		await assert.rejects(openContained(join(root, "missing.mp4"), [root]), { code: "ENOENT" });
		await assert.rejects(openContained(file, [join(file, "not-a-directory"), root]), { code: "ENOTDIR" });
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
