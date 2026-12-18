import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import pg from "pg";

const mode = process.argv[2] ?? "--acceptance";
if (!["--acceptance", "--unit-only"].includes(mode))
	throw new Error("Usage: test.ts [--acceptance|--unit-only]");

// Use configured or approved workspace tools without hiding optional native coverage.
for (const tool of ["FFMPEG", "FFPROBE", "PG_DUMP", "PG_RESTORE"] as const) {
	const nativePath = resolve(`.hoplite/native/bin/${tool.toLowerCase()}`);
	const configured =
		process.env[`KINEMA_TEST_${tool}`] ??
		process.env[`KINEMA_${tool}`] ??
		(existsSync(nativePath) ? nativePath : undefined);
	if (configured) {
		process.env[`KINEMA_TEST_${tool}`] = configured;
		process.env[`KINEMA_${tool}`] ??= configured;
	}
}
const database = process.env.HOST_TEST_DATABASE_URL ?? process.env.KINEMA_TEST_DATABASE_URL;
if (database) {
	process.env.HOST_TEST_DATABASE_URL = database;
	process.env.KINEMA_TEST_DATABASE_URL = database;
}
if (mode === "--acceptance") {
	if (!process.env.HOST_TEST_DATABASE_URL)
		throw new Error(
			"Native acceptance requires HOST_TEST_DATABASE_URL; use --unit-only for optional component tests.",
		);
	for (const name of ["FFMPEG", "FFPROBE", "PG_DUMP", "PG_RESTORE"] as const) {
		const executable = process.env[`KINEMA_TEST_${name}`];
		if (!executable)
			throw new Error(`Native acceptance requires KINEMA_TEST_${name} or installed workspace tools.`);
		const result = spawnSync(executable, [name.startsWith("PG_") ? "--version" : "-version"], {
			encoding: "utf8",
		});
		if (result.error || result.status !== 0) throw new Error(`Native acceptance cannot execute ${name}.`);
	}
	const pool = new pg.Pool({
		connectionString: process.env.HOST_TEST_DATABASE_URL,
		connectionTimeoutMillis: 5000,
	});
	try {
		await pool.query("SELECT 1");
	} catch {
		throw new Error("Native acceptance cannot connect to HOST_TEST_DATABASE_URL.");
	} finally {
		await pool.end();
	}
	process.stdout.write(
		"Acceptance prerequisites verified: PostgreSQL connection, dump/restore tools, FFmpeg and ffprobe. Database/native tests enabled.\n",
	);
} else {
	process.stdout.write("Unit-only mode: optional database/native tests may skip; not acceptance evidence.\n");
}
const native: string[] = [];
const unit: string[] = [];
for (const directory of ["apps/host/src", "shared/editor"]) {
	for (const file of await readdir(directory, { recursive: true })) {
		if (!file.endsWith(".test.ts")) continue;
		const path = join(directory, file);
		const source = await readFile(path, "utf8");
		(source.includes('from "node:test"') ? native : unit).push(path);
	}
}
for (const [command, args] of [
	[process.execPath, ["--experimental-transform-types", "--test", "--test-concurrency=1", ...native]],
	["bun", ["test", ...unit]],
] as const) {
	const result = spawnSync(command, args, { stdio: "inherit", env: process.env });
	if (result.error) throw result.error;
	if (result.status !== 0) process.exit(result.status ?? 1);
}
