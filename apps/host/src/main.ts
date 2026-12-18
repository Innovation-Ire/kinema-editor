import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { readConfig } from "./config.ts";
import { startDatabase } from "./database.ts";
import { createRuntime } from "./runtime.ts";
import { listen, registerClient } from "./server.ts";

const database = await startDatabase(await readConfig());
const config = database.config;
const bundledMigrations = fileURLToPath(new URL("./migrations/", import.meta.url));
let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
const close = async () => {
	try {
		await runtime?.close();
	} finally {
		await database.stop();
	}
};
try {
	runtime = await createRuntime(config, existsSync(bundledMigrations) ? bundledMigrations : undefined);
	const needsSetup = !(await runtime.repository.pool.query("SELECT 1 FROM host_owner LIMIT 1")).rowCount;
	runtime.start();
	registerClient(runtime.app, config);
	await listen(runtime.app, config, close);
	process.stdout.write(`Kinema host is listening at ${config.origin}\n`);
	if (needsSetup)
		process.stdout.write(
			`Create the first owner at ${config.origin}/setup. Read setupToken from ${join(config.dataDir, "host-identity.json")} (owner-only file).\n`,
		);
} catch (error) {
	await close();
	throw error;
}
