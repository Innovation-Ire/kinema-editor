import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { createPool } from "./db/pool.ts";

// Run after editor:build; this specifically covers the production bundle, not source imports.
test("built host automatically migrates, serves HTTP, shuts down and preserves state", {
	skip: process.env.KINEMA_TEST_BUILT_HOST !== "1",
	timeout: 90000,
}, async () => {
	const root = await mkdtemp(join(tmpdir(), "kinema-built-"));
	const reserve = createServer();
	await new Promise<void>((done) => reserve.listen(0, "127.0.0.1", done));
	const address = reserve.address();
	assert.ok(address && typeof address !== "string");
	const origin = `http://127.0.0.1:${address.port}`;
	await new Promise<void>((done) => reserve.close(() => done()));
	const env: NodeJS.ProcessEnv = {
		...process.env,
		KINEMA_DATA_DIR: root,
		KINEMA_PORT: String(address.port),
		KINEMA_ORIGIN: origin,
	};
	delete env.DATABASE_URL;
	let child: ChildProcess | undefined;
	const stop = async () => {
		if (!child || child.exitCode !== null) return;
		const exited = once(child, "exit");
		child.kill("SIGTERM");
		const timeout = setTimeout(() => child?.kill("SIGKILL"), 10000);
		try {
			assert.equal((await exited)[0], 0);
		} finally {
			clearTimeout(timeout);
		}
	};
	const start = async () => {
		child = spawn(process.execPath, [resolve("scripts/editor/local.ts"), "start"], {
			env,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let output = "";
		child.stdout?.on("data", (chunk) => {
			output += chunk;
		});
		child.stderr?.on("data", (chunk) => {
			output += chunk;
		});
		for (let attempt = 0; attempt < 300; attempt++) {
			assert.equal(child.exitCode, null, output);
			if (output.includes("Kinema host is listening")) {
				assert.doesNotMatch(output, /Sign-in\/provisioning failed/);
				assert.equal((await fetch(`${origin}/health`)).status, 200);
				return;
			}
			await new Promise((done) => setTimeout(done, 100));
		}
		throw new Error(`Host did not become ready: ${output}`);
	};
	const url = `postgresql://kinema@localhost/postgres?host=${encodeURIComponent(join(root, "pg-socket"))}`;
	try {
		await start();
		const identity = await readFile(join(root, "host-identity.json"), "utf8");
		let pool = createPool(url);
		try {
			assert.ok(Number((await pool.query("SELECT count(*) FROM host_migrations")).rows[0]?.count) > 0);
			await pool.query(
				"CREATE TABLE built_persistence (value text); INSERT INTO built_persistence VALUES ('saved')",
			);
		} finally {
			await pool.end();
		}
		await stop();
		await start();
		assert.equal(await readFile(join(root, "host-identity.json"), "utf8"), identity);
		pool = createPool(url);
		try {
			assert.equal((await pool.query("SELECT value FROM built_persistence")).rows[0]?.value, "saved");
		} finally {
			await pool.end();
		}
		await stop();
		// Fail after migrations and connector initialization; both pool and owned database must close.
		await rm(join(root, "legacy-objects"), { recursive: true, force: true });
		await writeFile(join(root, "legacy-objects"), "blocked fixture");
		child = spawn(process.execPath, [resolve("dist/host/main.mjs")], { env, stdio: "ignore" });
		const failed = once(child, "exit");
		const timeout = setTimeout(() => child?.kill("SIGKILL"), 10000);
		try {
			assert.equal((await failed)[0], 1);
		} finally {
			clearTimeout(timeout);
		}
		await assert.rejects(access(join(root, "postgres", "postmaster.pid")), { code: "ENOENT" });
		await rm(join(root, "legacy-objects"));
		await start();
		pool = createPool(url);
		try {
			await pool.query("UPDATE host_migrations SET checksum='deliberately-invalid-fixture-checksum'");
		} finally {
			await pool.end();
		}
		await stop();
		child = spawn(process.execPath, [resolve("dist/host/main.mjs")], {
			env,
			stdio: ["ignore", "ignore", "pipe"],
		});
		let diagnostics = "";
		child.stderr?.on("data", (chunk) => {
			diagnostics += chunk;
		});
		const migrationFailed = once(child, "exit");
		const migrationTimeout = setTimeout(() => child?.kill("SIGKILL"), 10000);
		try {
			assert.equal((await migrationFailed)[0], 1);
		} finally {
			clearTimeout(migrationTimeout);
		}
		assert.match(diagnostics, /Applied migration changed/);
		await assert.rejects(access(join(root, "postgres", "postmaster.pid")), { code: "ENOENT" });
	} finally {
		await stop();
		await rm(root, { recursive: true, force: true });
	}
});
