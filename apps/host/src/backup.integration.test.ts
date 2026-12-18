import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { HostConfig } from "./config.ts";
import { createPool, type Pool, requiredRow } from "./db/pool.ts";

const database = process.env.HOST_TEST_DATABASE_URL;
const tools = process.env.KINEMA_TEST_NATIVE_BIN;
const runtimeUrl = process.env.HOST_TEST_RUNTIME_ROOT
	? pathToFileURL(join(process.env.HOST_TEST_RUNTIME_ROOT, "apps/host/src/runtime.ts"))
	: new URL("./runtime.ts", import.meta.url);
const run = promisify(execFile);
type Runtime = {
	app: { request(url: string, init?: RequestInit): Promise<Response> };
	repository: { pool: Pool };
	close(): Promise<void>;
};

test("isolated backup restores project identity and authenticated original seeking at preserved paths", {
	skip: !database || !tools,
	timeout: 120000,
}, async (t) => {
	assert.ok(database);
	assert.ok(tools);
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
		ffmpeg: join(tools, "ffmpeg"),
		ffprobe: join(tools, "ffprobe"),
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
		await run(join(tools, "ffmpeg"), [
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
		csrf = String((await json("/session")).csrfToken);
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
		await host.close();
		host = undefined;
		await run(join(tools, "pg_dump"), [
			"--format=custom",
			`--file=${join(directory, "database.dump")}`,
			connection(sourceName),
		]);
		await run("tar", ["-cf", join(directory, "state-media.tar"), "-C", directory, "live"]);
		await rename(live, join(directory, "retired-source"));
		await rm(join(directory, "retired-source"), { recursive: true, force: true });
		await admin.query(`DROP DATABASE ${sourceName}`);
		created.splice(created.indexOf(sourceName), 1);
		await run(join(tools, "pg_restore"), [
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
		// Invalidate copied device sessions before using a fresh restored-host login.
		await host.repository.pool.query("UPDATE host_device_sessions SET revoked_at=clock_timestamp()");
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
		csrf = String((await json("/session")).csrfToken);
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
		const probe = await run(join(tools, "ffprobe"), [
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
			`Restore proof: full original ${bytes.length} bytes, sha256=${checksum}; database identities preserved; fresh-session project reopen, full read and two byte ranges passed.`,
		);
	} finally {
		await host?.close();
		for (const name of created.reverse()) await admin.query(`DROP DATABASE ${name}`);
		await admin.end();
		await rm(directory, { recursive: true, force: true });
	}
});
