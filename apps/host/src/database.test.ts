import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { readConfig } from "./config.ts";
import { startDatabase } from "./database.ts";
import { migrate } from "./db/migrate.ts";
import { createPool } from "./db/pool.ts";
import { PrivatePostgres, standalonePostgresPaths } from "./db/private-postgres.ts";

const env = Object.fromEntries(
	["POSTGRES", "INITDB", "PG_CTL"].map((name) => [
		`KINEMA_${name}`,
		process.env[`KINEMA_${name}`] ?? resolve(`.hoplite/native/bin/${name.toLowerCase()}`),
	]),
);
const native = Object.values(env).every(existsSync);

test("explicit database URL bypasses native discovery and preserves host identity", async () => {
	const root = await mkdtemp(join(tmpdir(), "kinema-db-"));
	try {
		const config = await readConfig({ KINEMA_DATA_DIR: root, DATABASE_URL: "postgres://external/owner" });
		const database = await startDatabase(config, { KINEMA_POSTGRES: "/missing/postgres" });
		assert.equal(database.config.databaseUrl, "postgres://external/owner");
		await database.stop();
		assert.equal((await readConfig({ KINEMA_DATA_DIR: root })).hostId, config.hostId);
		await assert.rejects(access(join(root, "postgres")), { code: "ENOENT" });
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("private PostgreSQL initializes, migrates, rejects competing owners and persists across restart", {
	skip: !native,
	timeout: 120000,
}, async () => {
	const root = await mkdtemp(join(tmpdir(), "kinema-db-"));
	const configs = await Promise.all([
		readConfig({ KINEMA_DATA_DIR: root }),
		readConfig({ KINEMA_DATA_DIR: root }),
	]);
	assert.equal(configs[0].hostId, configs[1].hostId);
	const config = configs[0];
	let database: Awaited<ReturnType<typeof startDatabase>> | undefined;
	try {
		const starts = await Promise.allSettled([startDatabase(config, env), startDatabase(config, env)]);
		const winners = starts.filter((result) => result.status === "fulfilled");
		assert.equal(winners.length, 1);
		assert.ok(winners[0]);
		database = winners[0].value;
		assert.match(
			String((starts.find((result) => result.status === "rejected") as PromiseRejectedResult).reason),
			/already owned/,
		);
		const rejectedOwner = new PrivatePostgres(await standalonePostgresPaths(env), root);
		await assert.rejects(rejectedOwner.start(), /already owned/);
		await rejectedOwner.stop();
		let pool = createPool(database.config.databaseUrl);
		try {
			await migrate(pool);
			// Runtime job claiming uses the single-key lock namespace.
			assert.equal(
				(await pool.query("SELECT pg_try_advisory_lock(1381191252) AS owned")).rows[0]?.owned,
				true,
			);
			await pool.query("SELECT pg_advisory_unlock(1381191252)");
			assert.ok(Number((await pool.query("SELECT count(*) FROM host_migrations")).rows[0]?.count) > 0);
			await pool.query("CREATE TABLE persistence_probe (value text)");
			await pool.query("INSERT INTO persistence_probe VALUES ('saved')");
			assert.equal((await pool.query("SHOW listen_addresses")).rows[0]?.listen_addresses, "");
		} finally {
			await pool.end();
		}
		await database.stop();
		database = await startDatabase(await readConfig({ KINEMA_DATA_DIR: root }), env);
		pool = createPool(database.config.databaseUrl);
		try {
			await migrate(pool);
			assert.equal((await pool.query("SELECT value FROM persistence_probe")).rows[0]?.value, "saved");
		} finally {
			await pool.end();
		}
	} finally {
		await database?.stop();
		await rm(root, { recursive: true, force: true });
	}
});

test("an orphaned postmaster is adopted after its host crashes", {
	skip: !native,
	timeout: 120000,
}, async () => {
	const root = await mkdtemp(join(tmpdir(), "kinema-db-"));
	const paths = await standalonePostgresPaths(env);
	const module = new URL("./db/private-postgres.ts", import.meta.url).href;
	const child = spawn(
		process.execPath,
		[
			"--experimental-transform-types",
			"--input-type=module",
			"-e",
			`import { PrivatePostgres } from ${JSON.stringify(module)}; const db = new PrivatePostgres(${JSON.stringify(paths)}, ${JSON.stringify(root)}); console.log(await db.start());`,
		],
		{ stdio: ["ignore", "pipe", "pipe"] },
	);
	let database: PrivatePostgres | undefined;
	try {
		await new Promise<void>((resolve, reject) => {
			let output = "";
			child.stdout.on("data", (chunk) => {
				output += chunk;
				if (output.includes("postgresql://")) resolve();
			});
			child.once("exit", (code) => reject(new Error(`Fixture host exited before ready: ${code}`)));
			child.once("error", reject);
		});
		const exited = new Promise((resolve) => child.once("exit", resolve));
		child.kill("SIGKILL");
		await exited;
		database = new PrivatePostgres(paths, root);
		const pool = createPool(await database.start());
		try {
			assert.equal((await pool.query("SELECT 42 AS value")).rows[0]?.value, 42);
		} finally {
			await pool.end();
		}
	} finally {
		child.kill("SIGKILL");
		await database?.stop();
		await rm(root, { recursive: true, force: true });
	}
});

test("incompatible existing data is never reset", { skip: !native, timeout: 120000 }, async () => {
	const root = await mkdtemp(join(tmpdir(), "kinema-db-"));
	const paths = await standalonePostgresPaths(env);
	const db = new PrivatePostgres(paths, root);
	try {
		await db.start();
		await db.stop();
		const versionPath = join(root, "postgres", "PG_VERSION");
		const actual = await readFile(versionPath, "utf8");
		await writeFile(versionPath, "999\n");
		await assert.rejects(new PrivatePostgres(paths, root).start(), /same major runtime/);
		assert.equal(await readFile(versionPath, "utf8"), "999\n");
		await writeFile(versionPath, actual);
	} finally {
		await db.stop();
		await rm(root, { recursive: true, force: true });
	}
});

test("long data roots preserve their socket and data across TMPDIR changes", {
	skip: !native,
	timeout: 120000,
}, async () => {
	const root = await mkdtemp(join(tmpdir(), "kinema-long-db-"));
	const data = join(root, "persistent-".repeat(12));
	const paths = await standalonePostgresPaths(env);
	const db = new PrivatePostgres(paths, data);
	const originalTmp = process.env.TMPDIR;
	let socket: string | null = null;
	try {
		process.env.TMPDIR = "/tmp";
		const firstUrl = await db.start();
		socket = new URL(firstUrl).searchParams.get("host");
		assert.ok(socket);
		const pool = createPool(firstUrl);
		try {
			await pool.query("CREATE TABLE socket_probe (value text); INSERT INTO socket_probe VALUES ('saved')");
		} finally {
			await pool.end();
		}
		await db.stop();
		await rm(socket, { recursive: true });
		process.env.TMPDIR = root;
		const nextUrl = await db.start();
		assert.equal(nextUrl, firstUrl);
		const restarted = createPool(nextUrl);
		try {
			assert.equal((await restarted.query("SELECT value FROM socket_probe")).rows[0]?.value, "saved");
		} finally {
			await restarted.end();
		}
	} finally {
		if (originalTmp === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = originalTmp;
		await db.stop();
		if (socket) await rm(socket, { recursive: true, force: true });
		await rm(root, { recursive: true, force: true });
	}
});
