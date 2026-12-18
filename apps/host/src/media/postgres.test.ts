import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Hono } from "hono";
import { Pool } from "pg";
import { PostgresMediaRepository } from "./postgres.ts";
import { createMediaRoutes, type MediaRouteEnv } from "./routes.ts";
import { MediaService } from "./service.ts";

const connectionString = process.env.HOST_TEST_DATABASE_URL;
const migrations = process.env.HOST_TEST_MIGRATIONS;
test("native PostgreSQL upload persistence, concurrency, HTTP isolation and retry", {
	skip: !connectionString || !migrations,
}, async () => {
	assert.ok(connectionString);
	assert.ok(migrations);
	const admin = new Pool({ connectionString });
	const schema = `media_test_${randomUUID().replaceAll("-", "")}`;
	const root = await mkdtemp(join(tmpdir(), "kinema-media-pg-"));
	let pool: Pool | undefined;
	try {
		await admin.query(`CREATE SCHEMA ${schema}`);
		const url = new URL(connectionString);
		url.searchParams.set("options", `-c search_path=${schema}`);
		pool = new Pool({ connectionString: url.toString(), max: 1 });
		await pool.query(await readFile(join(migrations, "0001_application.sql"), "utf8"));
		await pool.query(await readFile(join(migrations, "0002_host.sql"), "utf8"));
		await pool.query(
			"INSERT INTO users(id,email,name,created_at) VALUES('owner','owner@example.test','Owner',0)",
		);
		await pool.query("INSERT INTO teams(id,name,slug,created_at) VALUES('team','Team','team',0)");
		await pool.query(
			"INSERT INTO projects(id,team_id,name,created_at,updated_at) VALUES('project','team','Project',0,0),('other','team','Other',0,0)",
		);
		let repository = new PostgresMediaRepository(pool, root);
		await repository.initialize();
		await repository.initialize();
		const authorize = async (context: { userId: string }, project: string) => {
			if (context.userId !== "owner" || project !== "project")
				throw Object.assign(new Error("denied"), { status: 403 });
		};
		const service = () =>
			new MediaService({
				root,
				importRoots: [],
				repository,
				authorize,
				run: async () =>
					JSON.stringify({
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
					}),
			});
		let media = service();
		await media.initialize();
		const payload = Buffer.concat([
			Buffer.from([0, 0, 0, 24]),
			Buffer.from("ftypisom"),
			Buffer.alloc(300, 7),
		]);
		const checksum = createHash("sha256").update(payload).digest("hex");
		const upload = await media.beginUpload({ userId: "owner" }, "project", {
			filename: "same.mp4",
			contentType: "video/mp4",
			size: payload.length,
			checksum,
		});
		assert.equal(
			(await pool.query("SELECT user_id,temporary_path FROM host_uploads WHERE id=$1", [upload.id])).rows[0]
				.user_id,
			"owner",
		);
		const writes = await Promise.all([
			media.appendUpload({ userId: "owner" }, "project", upload.id, 0, payload.subarray(0, 100)),
			media.appendUpload({ userId: "owner" }, "project", upload.id, 0, payload.subarray(0, 100)),
		]);
		assert.deepEqual(writes, [100, 100]);
		await pool.end();
		pool = new Pool({ connectionString: url.toString(), max: 1 });
		repository = new PostgresMediaRepository(pool, root);
		media = service();
		assert.equal((await media.uploadStatus({ userId: "owner" }, "project", upload.id)).offset, 100);
		await media.appendUpload({ userId: "owner" }, "project", upload.id, 100, payload.subarray(100));
		const [original, retry] = await Promise.all([
			media.finishUpload({ userId: "owner" }, "project", upload.id),
			media.finishUpload({ userId: "owner" }, "project", upload.id),
		]);
		assert.equal(original.id, retry.id);
		assert.equal((await repository.list("project")).length, 1);
		assert.equal((await repository.get("project", original.id))?.descriptor.id, original.id);
		assert.equal(await repository.get("other", original.id), null);
		await pool.query("UPDATE host_media SET metadata=metadata || $2::jsonb WHERE id=$1", [
			original.id,
			JSON.stringify({ transcript: [{ start: 0, end: 1, text: "hello" }] }),
		]);
		assert.equal((await repository.transcript("project", original.id))?.[0]?.text, "hello");
		const app = new Hono<MediaRouteEnv>();
		app.use("*", async (c, next) => {
			if (c.req.header("x-test-auth")) c.set("session", { userId: c.req.header("x-test-auth") as string });
			await next();
		});
		app.route(
			"/api/editor",
			createMediaRoutes({ media, list: (project, limit, after) => repository.list(project, limit, after) }),
		);
		assert.equal((await app.request(`/api/editor/projects/project/media/${original.id}`)).status, 401);
		assert.equal(
			(
				await app.request(`/api/editor/projects/other/media/${original.id}`, {
					headers: { "x-test-auth": "owner" },
				})
			).status,
			403,
		);
		const response = await app.request(`/api/editor/projects/project/media/${original.id}`, {
			headers: { "x-test-auth": "owner" },
		});
		assert.equal(response.status, 200);
		const body = await response.text();
		assert.ok(!body.includes(root));
		assert.ok(!body.includes('"path"'));
		const ranged = await app.request(`/api/editor/projects/project/media/${original.id}/original`, {
			headers: { "x-test-auth": "owner", range: "bytes=4-7" },
		});
		assert.equal(ranged.status, 206);
		assert.equal(await ranged.text(), "ftyp");
		const create = await app.request("/api/editor/projects/project/uploads", {
			method: "POST",
			headers: { "x-test-auth": "owner", "content-type": "application/json" },
			body: JSON.stringify({
				filename: "retry.mp4",
				contentType: "video/mp4",
				size: payload.length,
				checksum,
			}),
		});
		assert.equal(create.status, 201);
		const pending = (await create.json()) as { id: string };
		assert.equal(
			(
				await app.request(`/api/editor/projects/project/uploads/${pending.id}`, {
					method: "PUT",
					headers: { "x-test-auth": "owner", "Upload-Offset": "0" },
					body: payload,
				})
			).status,
			200,
		);
		const complete = await app.request(`/api/editor/projects/project/uploads/${pending.id}/complete`, {
			method: "POST",
			headers: { "x-test-auth": "owner" },
		});
		assert.equal(complete.status, 200);
		assert.equal(((await complete.json()) as { id: string }).id, original.id);
		assert.equal((await pool.query("SELECT count(*) FROM host_media")).rows[0].count, "1");
	} finally {
		await pool?.end();
		await admin.query(`DROP SCHEMA ${schema} CASCADE`);
		await admin.end();
		await rm(root, { recursive: true, force: true });
	}
});
