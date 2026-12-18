import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PostgresMediaRepository } from "../db/media.ts";
import { migrate } from "../db/migrate.ts";
import { createPool, type Pool, requiredRow } from "../db/pool.ts";
import { assertProjectAccess, HostRepository } from "../db/repository.ts";
import { createToolRunner, FFMPEG_BASE } from "./process.ts";
import { createReviewMedia } from "./review.ts";
import { MediaService } from "./service.ts";

const database = process.env.HOST_TEST_DATABASE_URL,
	ffmpeg = process.env.KINEMA_TEST_FFMPEG,
	ffprobe = process.env.KINEMA_TEST_FFPROBE;
test("native review originals and published cuts preserve video identity and enforce access", {
	skip: !database || !ffmpeg || !ffprobe,
}, async () => {
	assert.ok(database);
	assert.ok(ffmpeg);
	assert.ok(ffprobe);
	const admin = createPool(database);
	const schema = `review_${randomUUID().replaceAll("-", "")}`;
	const root = await mkdtemp(join(tmpdir(), "review-test-"));
	let pool: Pool | undefined;
	try {
		await admin.query(`CREATE SCHEMA ${schema}`);
		const url = new URL(database);
		url.searchParams.set("options", `-c search_path=${schema}`);
		pool = createPool(url.toString());
		await migrate(pool);
		await pool.query(
			"INSERT INTO users(id,email,name,created_at) VALUES('owner','owner@test','Owner',0),('viewer','viewer@test','Viewer',0)",
		);
		await pool.query("INSERT INTO host_owner(user_id,password_hash) VALUES('owner','test-only')");
		await pool.query("INSERT INTO teams(id,name,slug,created_at) VALUES('team','Team','team',0)");
		await pool.query(
			"INSERT INTO projects(id,team_id,name,created_at,updated_at) VALUES('project','team','Project',0,0)",
		);
		await pool.query(
			"INSERT INTO host_project_members(project_id,user_id,role,can_download) VALUES('project','viewer','viewer',false)",
		);
		const run = createToolRunner({ ffmpeg, ffprobe });
		const source = join(root, "source.mp4");
		await run("ffmpeg", [
			...FFMPEG_BASE,
			"-f",
			"lavfi",
			"-i",
			"color=red:s=320x180:r=24:d=1",
			"-c:v",
			"libx264",
			"-threads",
			"1",
			source,
		]);
		const repository = new PostgresMediaRepository(pool);
		const db = pool;
		const media = new MediaService<{ userId: string }>({
			root: join(root, "media"),
			importRoots: [root],
			repository,
			run,
			authorize: (context, project, action) =>
				assertProjectAccess(
					db,
					context.userId,
					project,
					action === "import" || action === "render" ? "edit" : action,
				),
		});
		await media.initialize();
		const original = await media.importFile({ userId: "owner" }, "project", source, "video/mp4");
		const videoId = String(
			requiredRow(await pool.query("SELECT video_id FROM host_media WHERE id=$1", [original.id])).video_id,
		);
		const retry = await media.importFile({ userId: "owner" }, "project", source, "video/mp4");
		assert.equal(retry.id, original.id);
		assert.equal(requiredRow(await pool.query("SELECT count(*) AS n FROM videos")).n, "1");
		await repository.relink("project", original.id, original.path);
		assert.equal(
			requiredRow(await pool.query("SELECT video_id FROM host_media WHERE id=$1", [original.id])).video_id,
			videoId,
		);
		const host = new HostRepository(pool);
		const sequence = await host.createSequence("owner", {
			projectId: "project",
			name: "Cut",
			width: 320,
			height: 180,
			rateNum: 24,
			rateDen: 1,
			startTimecode: "00:00:00:00",
			audioSampleRate: 48000,
		});
		await host.submit({
			projectId: "project",
			sequenceId: String(sequence.id),
			requesterId: "owner",
			action: "edit",
			idempotencyKey: "test",
			instructions: "Cut",
			expectedRevisionId: null,
		});
		const job = await host.claim("worker");
		assert.ok(job);
		const revision = await host.saveCandidate(job.lease, {
			snapshot: { tracks: [] },
			operations: [],
			media: [{ id: original.id, sha256: original.fingerprint }],
		});
		const artifact = await host.recordArtifact(job.lease, {
			revisionId: String(revision.id),
			profile: { format: "mp4" },
			localPath: original.path,
			sha256: original.fingerprint,
			sizeBytes: String(original.size),
			validation: { valid: true },
		});
		const published = await host.publish(job.lease, {
			artifactId: String(artifact.id),
			body: "Done",
			title: "Cut",
			durationSeconds: 1,
			sourceVideoIds: [],
		});
		const cutId = String(published.video_id);
		assert.equal(
			requiredRow(await pool.query("SELECT raw_id FROM video_links WHERE cut_id=$1", [cutId])).raw_id,
			videoId,
		);
		const callbacks = createReviewMedia({
			pool,
			media,
			artifactRoot: join(root, "media", "originals"),
			thumbnailRoot: join(root, "thumbnails"),
		});
		const session = {
			id: "session",
			userId: "owner",
			csrfHash: "test",
			expiresAt: new Date(Date.now() + 60000),
		};
		for (const id of [videoId, cutId]) {
			const dto = (await (
				await callbacks.playback(session, id, new Request("http://host/api/videos/id/playback"))
			).json()) as { provider: string; src: string; thumbnailUrl: string };
			assert.equal(dto.provider, "local");
			assert.ok(!JSON.stringify(dto).includes(root));
			const bytes = await callbacks.playback(
				session,
				id,
				new Request(`http://host${dto.src}`, { headers: { range: "bytes=0-31" } }),
			);
			assert.equal(bytes.status, 206);
			assert.equal((await bytes.arrayBuffer()).byteLength, 32);
			const thumbnail = await callbacks.thumbnail?.(
				session,
				id,
				new Request(`http://host${dto.thumbnailUrl}`),
			);
			assert.ok(thumbnail);
			assert.equal(thumbnail.headers.get("content-type"), "image/jpeg");
			assert.ok((await thumbnail.arrayBuffer()).byteLength > 100);
			await assert.rejects(
				callbacks.download?.(
					{ ...session, userId: "viewer" },
					id,
					id === videoId ? "source" : "proxy",
					new Request("http://host"),
				) ?? Promise.resolve(),
				/permission/,
			);
			const download = await callbacks.download?.(
				session,
				id,
				id === videoId ? "source" : "proxy",
				new Request("http://host"),
			);
			assert.equal(download?.status, 200);
			const downloadDto = (await download?.json()) as { url: string; filename: string; expiresAt: number };
			assert.ok(downloadDto.filename);
			assert.ok(downloadDto.expiresAt > Date.now());
			const downloaded = await callbacks.download?.(
				session,
				id,
				id === videoId ? "source" : "proxy",
				new Request(`http://host${downloadDto.url}`),
			);
			assert.equal((await downloaded?.arrayBuffer())?.byteLength, original.size);
		}
		await pool.query("UPDATE users SET removed_at=1 WHERE id='owner'");
		await assert.rejects(callbacks.playback(session, cutId, new Request("http://host?media=1")), /revoked/);
	} finally {
		await pool?.end();
		await admin.query(`DROP SCHEMA ${schema} CASCADE`);
		await admin.end();
		await rm(root, { recursive: true, force: true });
	}
});
