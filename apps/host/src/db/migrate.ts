import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { type Pool, transaction } from "./pool.ts";

export async function migrate(
	pool: Pool,
	directory = fileURLToPath(new URL("../../migrations/", import.meta.url)),
): Promise<void> {
	const files = (await readdir(directory)).filter((name) => /^\d+_.*\.sql$/.test(name)).sort();
	await transaction(pool, async (db) => {
		await db.query("SELECT pg_advisory_xact_lock(1381191251)");
		await db.query(`CREATE TABLE IF NOT EXISTS host_migrations (
   name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT clock_timestamp())`);
		for (const name of files) {
			const sql = await readFile(join(directory, name), "utf8");
			const checksum = createHash("sha256").update(sql).digest("hex");
			const prior = (await db.query("SELECT checksum FROM host_migrations WHERE name=$1", [name])).rows[0];
			if (prior) {
				if (prior.checksum !== checksum) throw new Error(`Applied migration changed: ${name}`);
				continue;
			}
			await db.query(sql);
			await db.query("INSERT INTO host_migrations(name,checksum) VALUES($1,$2)", [name, checksum]);
		}
	});
}
