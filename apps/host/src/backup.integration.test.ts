import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { HostConfig } from "./config.ts";
import { createPool, type Pool, requiredRow } from "./db/pool.ts";

const database = process.env.HOST_TEST_DATABASE_URL;
const tool = (name: string) => process.env[`KINEMA_TEST_${name.toUpperCase()}`] ?? name;
const runtimeUrl = process.env.HOST_TEST_RUNTIME_ROOT
	? pathToFileURL(join(process.env.HOST_TEST_RUNTIME_ROOT, "apps/host/src/runtime.ts"))
	: new URL("./runtime.ts", import.meta.url);
const run = promisify(execFile);
type Runtime = {
	app: { request(url: string, init?: RequestInit): Promise<Response> };
	repository: { pool: Pool };
	start(): void;
	close(): Promise<void>;
};

test("isolated backup reopens persisted edits, review threads, jobs and authenticated media at preserved paths", {
	skip: !database,
	timeout: 120000,
}, async (t) => {
	assert.ok(database);
	const { createRuntime } = (await import(runtimeUrl.href)) as {
		createRuntime(config: HostConfig): Promise<Runtime>;
	};
	const admin = createPool(database);
	const suffix = randomUUID().replaceAll("-", "");
	const sourceName = `backup_source_${suffix}`,
		restoredName = `backup_restored_${suffix}`;
	const directory = await mkdtemp(join(tmpdir(), "kinema-backup-integration-"));
	const live = join(directory, "live"),
		approved = join(live, "originals"),
		state = join(live, "state");
	const origin = "http://127.0.0.1:5297";
	const password = "disposable backup fixture password";
	const created: string[] = [];
	let host: Runtime | undefined;
	const connection = (name: string) => {
		const url = new URL(database);
		url.pathname = `/${name}`;
		url.searchParams.delete("options");
		return url.toString();
	};
	const config = (name: string): HostConfig => ({
		hostId: suffix,
		dataDir: state,
		databaseUrl: connection(name),
		origin,
		bind: "127.0.0.1",
		port: 5297,
		setupToken: "s".repeat(32),
		assetsDir: state,
		mediaRoots: [approved],
		ffmpeg: tool("ffmpeg"),
		ffprobe: tool("ffprobe"),
	});
	let cookie = "",
		csrf = "";
	const request = async (path: string, body?: unknown, extra: Record<string, string> = {}) => {
		assert.ok(host);
		return host.app.request(`${origin}/api/editor${path}`, {
			method: body === undefined ? "GET" : "POST",
			headers: {
				origin,
				cookie,
				"x-csrf-token": csrf,
				...(body === undefined ? {} : { "content-type": "application/json" }),
				...extra,
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
	};
	const json = async (path: string, body?: unknown, status = 200) => {
		const response = await request(path, body);
		assert.equal(response.status, status, await response.clone().text());
		return (await response.json()) as Record<string, unknown>;
	};
	try {
		for (const name of [sourceName, restoredName]) {
			await admin.query(`CREATE DATABASE ${name}`);
			created.push(name);
		}
		await mkdir(approved, { recursive: true, mode: 0o700 });
		await mkdir(state, { mode: 0o700 });
		const source = join(approved, "full-original.mp4");
		await run(tool("ffmpeg"), [
			"-nostdin",
			"-v",
			"error",
			"-f",
			"lavfi",
			"-i",
			"testsrc2=size=160x90:rate=24:duration=2",
			"-c:v",
			"libx264",
			"-threads",
			"1",
			"-pix_fmt",
			"yuv420p",
			source,
		]);
		const bytes = await readFile(source);
		const checksum = createHash("sha256").update(bytes).digest("hex");
		host = await createRuntime(config(sourceName));
		const setup = await request("/setup", {
			name: "Backup Owner",
			email: "backup@example.test",
			password,
			deviceName: "Before backup",
			setupToken: "s".repeat(32),
		});
		assert.equal(setup.status, 201, await setup.clone().text());
		cookie = setup.headers.get("set-cookie")?.split(";")[0] ?? "";
		assert.ok(cookie);
		const initialSession = await json("/session");
		csrf = String(initialSession.csrfToken);
		const project = await json("/projects", { name: "Restorable project" }, 201);
		const projectId = String(project.id);
		const roots = await json(`/projects/${projectId}/roots`);
		const rootId = (roots.roots as { id: string }[])[0]?.id;
		assert.ok(rootId);
		const imported = await json(
			`/projects/${projectId}/imports`,
			{ rootId, relativePath: "full-original.mp4", idempotencyKey: "backup-original" },
			201,
		);
		const mediaId = String(imported.id);
		const query = "SELECT id,project_id,video_id,local_path,sha256,size_bytes FROM host_media WHERE id=$1";
		const before = requiredRow(await host.repository.pool.query(query, [mediaId]));
		assert.equal(before.sha256, checksum);
		assert.ok(before.video_id);
		const sequence = await json(
			`/projects/${projectId}/sequences`,
			{
				name: "Recoverable edit",
				sourceRanges: [{ mediaId, sourceInFrame: 0, sourceOutFrame: 48 }],
				idempotencyKey: "backup-sequence",
			},
			201,
		);
		const sequenceId = String(sequence.id);
		const sequencePath = `/sequences/${sequenceId}`;
		const jobs = (value: Record<string, unknown>) => value.jobs as Record<string, unknown>[];
		const revisions = (value: Record<string, unknown>) => value.revisions as Record<string, unknown>[];
		const waitForPublication = async (jobId: string) => {
			const deadline = Date.now() + 30000;
			while (Date.now() < deadline) {
				const job = await json(`/jobs/${jobId}`);
				if (job.state === "published") return job;
				assert.ok(!["failed", "cancelled"].includes(String(job.state)), JSON.stringify(job));
				await delay(100);
			}
			assert.fail(`Job ${jobId} did not publish within 30 seconds`);
		};
		const initialJob = jobs(await json(sequencePath))[0];
		assert.ok(initialJob);
		host.start();
		await waitForPublication(String(initialJob.id));
		const initialCut = await json(sequencePath);
		const initialRevision = revisions(initialCut)[0];
		assert.ok(initialRevision?.videoId);
		assert.equal(initialRevision.durationFrames, 48);
		assert.equal(initialRevision.parentId, null);
		const comment = await json(
			`${sequencePath}/requests`,
			{
				action: "discussion",
				text: "Keep the opening shot",
				expectedRevisionId: initialRevision.id,
				range: { startFrame: 12, endFrame: 24 },
				idempotencyKey: "backup-comment",
			},
			201,
		);
		const editedJob = await json(
			`${sequencePath}/sources`,
			{
				expectedRevisionId: initialRevision.id,
				sourceRanges: [{ mediaId, sourceInFrame: 24, sourceOutFrame: 48 }],
				idempotencyKey: "backup-append",
			},
			202,
		);
		await waitForPublication(String(editedJob.id));
		const editedCut = await json(sequencePath);
		const editedRevision = revisions(editedCut).find((r) => r.id === editedCut.currentRevisionId);
		assert.ok(editedRevision?.videoId);
		assert.equal(editedRevision.parentId, initialRevision.id);
		assert.equal(editedRevision.durationFrames, 72);
		const originThread = {
			videoId: initialRevision.videoId,
			parentId: comment.id,
			commentId: comment.id,
			revisionId: initialRevision.id,
		};
		const replyInput = {
			action: "discussion",
			text: "The opening is retained in the extended cut",
			expectedRevisionId: editedRevision.id,
			origin: originThread,
			idempotencyKey: "backup-thread-reply",
		};
		const reply = await json(`${sequencePath}/requests`, replyInput, 201);
		// Recreate without starting workers so queued/cancelled jobs are backed up deterministically.
		await host.close();
		host = undefined;
		host = await createRuntime(config(sourceName));
		const restoreInput = {
			revisionId: initialRevision.id,
			expectedRevisionId: editedRevision.id,
			idempotencyKey: "backup-pending-restore",
		};
		const cancelledJob = await json(
			`${sequencePath}/restore`,
			{
				...restoreInput,
				idempotencyKey: "backup-cancelled-restore",
			},
			202,
		);
		await json(`/jobs/${cancelledJob.id}/cancel`, {});
		const pendingJob = await json(`${sequencePath}/restore`, restoreInput, 202);
		const savedCut = await json(sequencePath);
		assert.equal(revisions(savedCut).length, 2);
		assert.equal(jobs(savedCut).length, 4);
		assert.equal(jobs(savedCut).find((j) => j.id === pendingJob.id)?.state, "queued");
		assert.equal(jobs(savedCut).find((j) => j.id === cancelledJob.id)?.state, "cancelled");
		const comments = savedCut.comments as Record<string, unknown>[];
		assert.equal(comments.find((c) => c.id === comment.id)?.videoId, initialRevision.videoId);
		assert.deepEqual(comments.find((c) => c.id === comment.id)?.range, { start: 0.5, end: 1 });
		assert.equal(comments.find((c) => c.id === reply.id)?.parentId, comment.id);
		assert.equal(comments.find((c) => c.id === reply.id)?.videoId, initialRevision.videoId);
		const revisionQuery = "SELECT * FROM host_revisions WHERE sequence_id=$1 ORDER BY created_at,id";
		const savedRevisions = (await host.repository.pool.query(revisionQuery, [sequenceId])).rows;
		const artifactChecksums = new Map<string, string>();
		for (const revision of revisions(savedCut)) {
			const artifact = await request(String(revision.previewUrl).replace("/api/editor", ""));
			assert.equal(artifact.status, 200);
			artifactChecksums.set(
				String(revision.id),
				createHash("sha256")
					.update(Buffer.from(await artifact.arrayBuffer()))
					.digest("hex"),
			);
		}
		await host.close();
		host = undefined;
		await run(tool("pg_dump"), [
			"--format=custom",
			`--file=${join(directory, "database.dump")}`,
			connection(sourceName),
		]);
		await run("tar", ["-cf", join(directory, "state-media.tar"), "-C", directory, "live"]);
		await rename(live, join(directory, "retired-source"));
		await rm(join(directory, "retired-source"), { recursive: true, force: true });
		await admin.query(`DROP DATABASE ${sourceName}`);
		created.splice(created.indexOf(sourceName), 1);
		await run(tool("pg_restore"), [
			"--exit-on-error",
			"--no-owner",
			`--dbname=${connection(restoredName)}`,
			join(directory, "database.dump"),
		]);
		await run("tar", [
			"--extract",
			"--preserve-permissions",
			"-f",
			join(directory, "state-media.tar"),
			"-C",
			directory,
		]);
		assert.equal(
			createHash("sha256")
				.update(await readFile(source))
				.digest("hex"),
			checksum,
		);
		host = await createRuntime(config(restoredName));
		assert.deepEqual(requiredRow(await host.repository.pool.query(query, [mediaId])), before);
		assert.deepEqual((await host.repository.pool.query(revisionQuery, [sequenceId])).rows, savedRevisions);
		await host.close();
		host = undefined;
		host = await createRuntime(config(restoredName));
		// Revoke the copied session through the supported API, then authenticate afresh.
		const copiedSession = await json("/session");
		const copiedDevice = (copiedSession.devices as { id: string; current: boolean }[]).find((d) => d.current);
		assert.ok(copiedDevice);
		await json(`/devices/${copiedDevice.id}/revoke`, {});
		assert.equal((await request(`/projects/${projectId}/media/${mediaId}/original`)).status, 401);
		cookie = "";
		csrf = "";
		const login = await request("/sign-in", {
			email: "backup@example.test",
			password,
			deviceName: "After restore",
		});
		assert.equal(login.status, 200, await login.clone().text());
		cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
		assert.ok(cookie);
		const recoveredSession = await json("/session");
		csrf = String(recoveredSession.csrfToken);
		assert.deepEqual(recoveredSession.user, initialSession.user);
		const reopenedCut = await json(sequencePath);
		for (const field of [
			"id",
			"projectId",
			"name",
			"currentRevisionId",
			"revisions",
			"messages",
			"comments",
			"jobs",
		])
			assert.deepEqual(reopenedCut[field], savedCut[field], `Recovered ${field}`);
		assert.deepEqual((await host.repository.pool.query(revisionQuery, [sequenceId])).rows, savedRevisions);
		assert.deepEqual(await json(`${sequencePath}/requests`, replyInput, 201), reply);
		assert.equal((await json(`${sequencePath}/restore`, restoreInput, 202)).id, pendingJob.id);
		assert.equal(
			(await request(`${sequencePath}/restore`, restoreInput, { "x-csrf-token": "invalid" })).status,
			403,
		);
		for (const revision of revisions(reopenedCut)) {
			const artifact = await request(String(revision.previewUrl).replace("/api/editor", ""));
			assert.equal(artifact.status, 200);
			assert.equal(
				createHash("sha256")
					.update(Buffer.from(await artifact.arrayBuffer()))
					.digest("hex"),
				artifactChecksums.get(String(revision.id)),
			);
		}
		host.start();
		const resumedJob = await waitForPublication(String(pendingJob.id));
		assert.equal(resumedJob.requestId, pendingJob.requestId);
		const resumedCut = await json(sequencePath);
		assert.equal(revisions(resumedCut).length, 3);
		const resumedRevision = revisions(resumedCut).find((r) => r.id === resumedCut.currentRevisionId);
		assert.equal(resumedRevision?.parentId, editedRevision.id);
		assert.equal(resumedRevision?.durationFrames, 48);
		assert.equal(jobs(resumedCut).find((j) => j.id === cancelledJob.id)?.state, "cancelled");
		assert.equal(jobs(resumedCut).length, 4);
		const projects = await json("/projects");
		assert.ok(JSON.stringify(projects).includes(projectId));
		assert.ok(JSON.stringify(projects).includes("Restorable project"));
		const catalogue = await json(`/projects/${projectId}/media`);
		assert.ok(JSON.stringify(catalogue).includes(mediaId));
		const full = await request(`/projects/${projectId}/media/${mediaId}/original`);
		assert.equal(full.status, 200);
		assert.equal(
			createHash("sha256")
				.update(Buffer.from(await full.arrayBuffer()))
				.digest("hex"),
			checksum,
		);
		const seek = await request(`/projects/${projectId}/media/${mediaId}/original`, undefined, {
			range: "bytes=128-255",
		});
		assert.equal(seek.status, 206);
		assert.equal(seek.headers.get("content-range"), `bytes 128-255/${bytes.length}`);
		assert.deepEqual(Buffer.from(await seek.arrayBuffer()), bytes.subarray(128, 256));
		const playback = await request(`/projects/${projectId}/media/${mediaId}/playback`, undefined, {
			range: "bytes=0-31",
		});
		assert.equal(playback.status, 206);
		assert.equal((await playback.arrayBuffer()).byteLength, 32);
		const probe = await run(tool("ffprobe"), [
			"-v",
			"error",
			"-show_entries",
			"format=duration:stream=nb_frames",
			"-of",
			"json",
			source,
		]);
		assert.equal(JSON.parse(probe.stdout).streams[0].nb_frames, "48");
		t.diagnostic(
			`Restore proof: full original ${bytes.length} bytes, sha256=${checksum}; two published revisions, review thread origins and four durable jobs survived restore and runtime close/recreate; queued restore published a third revision; original and rendered artifact hashes, fresh-session identity, CSRF and byte ranges passed (in-process runtime, not network or installed-service proof).`,
		);
	} finally {
		await host?.close();
		for (const name of created.reverse()) await admin.query(`DROP DATABASE ${name}`);
		await admin.end();
		await rm(directory, { recursive: true, force: true });
	}
});
