import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_WORKSPACE_CONFIG } from "../../../desktop/src/host/watcher/config.ts";
import { PostgresMediaRepository } from "../db/media.ts";
import { migrate } from "../db/migrate.ts";
import { createPool } from "../db/pool.ts";
import { IndexedMediaService, LegacyLifecycle } from "./lifecycle.ts";
import { PostgresWatcherIndex } from "./watcher.ts";

const url = process.env.HOST_TEST_DATABASE_URL;
test("PostgreSQL watcher indexes approved roots in place and survives changes, missing sources and restart", {
	skip: !url,
}, async () => {
	const admin = createPool(url!);
	const schema = `watch_${randomUUID().replaceAll("-", "")}`;
	const directory = await mkdtemp(join(tmpdir(), "watch-pg-"));
	let pool: ReturnType<typeof createPool> | undefined;
	try {
		await admin.query(`CREATE SCHEMA ${schema}`);
		const dburl = new URL(url!);
		dburl.searchParams.set("options", `-c search_path=${schema}`);
		pool = createPool(dburl.toString(), 4);
		await migrate(pool);
		await pool.query(
			"INSERT INTO users(id,email,name,role,created_at) VALUES('owner','owner@example.test','Owner','admin',0)",
		);
		await pool.query("INSERT INTO host_owner(user_id,password_hash) VALUES('owner','unused-test-hash')");
		await pool.query("INSERT INTO teams(id,name,slug,created_at) VALUES('team','Team','team',0)");
		await pool.query(
			"INSERT INTO projects(id,team_id,name,created_at,updated_at) VALUES('project','team','Project',0,0)",
		);
		const source = join(directory, "source"),
			storage = join(directory, "storage"),
			outside = join(directory, "outside");
		await mkdir(source);
		await mkdir(outside);
		const payload = (n: number) =>
			Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(40, n)]);
		const file = join(source, "take.mp4");
		await writeFile(file, payload(1));
		await writeFile(join(outside, "secret.mp4"), payload(2));
		await symlink(outside, join(source, "escape"));
		let probes = 0,
			denied = false;
		const media = new IndexedMediaService({
			root: storage,
			importRoots: [source],
			repository: new PostgresMediaRepository(pool),
			authorize: async (_context: { userId: string }, project: string) => {
				assert.equal(project, "project");
				if (denied) throw new Error("revoked");
			},
			run: async () => {
				probes++;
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
			},
		});
		await media.initialize();
		const options = {
			pool,
			media,
			context: { userId: "owner" },
			roots: [
				{
					id: "root",
					projectId: "project",
					path: source,
					config: {
						...DEFAULT_WORKSPACE_CONFIG,
						folders: [{ path: "", kind: "raw" as const }],
						stabilityMs: 0,
					},
				},
			],
			scanIntervalMs: 20,
		};
		let watcher = new LegacyLifecycle(options);
		const index = new PostgresWatcherIndex(pool);
		const scan = watcher.scan();
		assert.equal(watcher.scan(), scan);
		const initial = await scan;
		assert.equal(
			initial.errors,
			0,
			(await index.listFiles("root"))
				.map((file) => file.error)
				.filter(Boolean)
				.join("; "),
		);
		assert.equal(initial.indexed, 1);
		assert.equal(probes, 1);
		const first = (await index.getFile("root", "take.mp4"))!;
		assert.ok(first.videoId);
		assert.deepEqual(await readdir(join(storage, "originals")), []);
		assert.deepEqual(await readFile(file), payload(1));
		assert.equal((await media.resolve(options.context, "project", first.videoId!)).path, file);
		assert.equal(
			await (
				await media.original(options.context, "project", first.videoId!, new Request("https://host/original"))
			)
				.arrayBuffer()
				.then((b) => b.byteLength),
			52,
		);
		await watcher.stop();
		watcher = new LegacyLifecycle(options);
		assert.equal((await watcher.scan()).indexed, 0);
		assert.equal(probes, 1);
		await writeFile(file, payload(3));
		assert.equal((await watcher.scan()).indexed, 1);
		const second = (await index.getFile("root", "take.mp4"))!;
		assert.notEqual(first.videoId, second.videoId);
		assert.equal((await index.getVideo(first.videoId!))!.retired, true);
		await assert.rejects(media.resolve(options.context, "project", first.videoId!));
		await rename(file, join(source, "renamed.mp4"));
		await watcher.scan();
		assert.equal((await index.getFile("root", "take.mp4"))!.missing, true);
		const moved = (await index.getFile("root", "renamed.mp4"))!;
		assert.equal(moved.videoId, null);
		assert.match(moved.error!, /explicitly relink/);
		assert.equal((await media.options.repository.get("project", second.videoId!))!.path, file);
		await assert.rejects(media.resolve(options.context, "project", second.videoId!));
		// Returning the source to its original location recovers it without rewriting its identity.
		await rename(join(source, "renamed.mp4"), file);
		await watcher.scan();
		assert.equal((await index.getFile("root", "take.mp4"))!.missing, false);
		assert.equal((await media.resolve(options.context, "project", second.videoId!)).path, file);
		await rename(source, join(directory, "detached"));
		await watcher.scan();
		assert.equal((await index.getFile("root", "take.mp4"))!.missing, true);
		await assert.rejects(media.resolve(options.context, "project", second.videoId!));
		await rename(join(directory, "detached"), source);
		await watcher.scan();
		assert.equal((await index.getFile("root", "take.mp4"))!.missing, false);
		denied = true;
		await assert.rejects(watcher.scan(), /revoked/);
		denied = false;
		const unapproved = new LegacyLifecycle({
			...options,
			roots: [{ id: "other", projectId: "project", path: outside }],
		});
		await assert.rejects(unapproved.scan(), /explicitly configured/);
		await unapproved.stop();
		const bounded = new LegacyLifecycle({ ...options, maxEntries: 1 });
		await assert.rejects(bounded.scan(), /entry limit/);
		assert.equal((await index.getFile("root", "take.mp4"))!.missing, false);
		await bounded.stop();
		await writeFile(join(source, "invalid.mp4"), "not a movie");
		assert.equal((await watcher.scan()).errors, 1);
		assert.ok((await index.getFile("root", "invalid.mp4"))!.error);
		await rm(join(source, "invalid.mp4"));
		const stable = new LegacyLifecycle({
			...options,
			roots: [{ ...options.roots[0]!, config: { ...options.roots[0]!.config, stabilityMs: 60000 } }],
		});
		assert.equal((await stable.scan()).indexed, 0);
		await stable.stop();
		await watcher.start();
		await watcher.stop();
		await assert.rejects(watcher.scan(), /stopped/);
		assert.equal((await pool.query("SELECT count(*) AS n FROM host_media")).rows[0]!.n, "2");
		await writeFile(join(source, "pending.mp4"), payload(4));
		let began!: () => void;
		const entered = new Promise<void>((r) => {
			began = r;
		});
		const cancellable = new IndexedMediaService({
			...media.options,
			run: async (_tool, _args, runOptions) => {
				began();
				return new Promise<string>((_resolve, reject) => {
					runOptions!.signal!.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
				});
			},
		});
		const shuttingDown = new LegacyLifecycle({ ...options, media: cancellable });
		const pending = shuttingDown.scan();
		const rejected = assert.rejects(pending);
		await entered;
		await shuttingDown.stop();
		await rejected;
	} finally {
		await pool?.end();
		await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
		await admin.end();
		await rm(directory, { recursive: true, force: true });
	}
});
