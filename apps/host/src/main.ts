import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { readConfig } from "./config.ts";
import { startDatabase } from "./database.ts";
import { createRuntime } from "./runtime.ts";
import { listen, listenControl, registerClient } from "./server.ts";

const launch = await readConfig();
const control = process.argv.includes("--control");
if (
	control &&
	(launch.databaseUrl ||
		!["127.0.0.1", "::1", "localhost"].includes(launch.bind) ||
		process.platform === "win32")
)
	throw new Error(
		"Local agent control requires a private local database and a loopback host on macOS or Linux",
	);
const database = await startDatabase(launch);
const config = database.config;
const bundledMigrations = fileURLToPath(new URL("./migrations/", import.meta.url));
let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
let closeControl: (() => Promise<void>) | undefined;
const close = async () => {
	try {
		try {
			await closeControl?.();
		} finally {
			await runtime?.close();
		}
	} finally {
		await database.stop();
	}
};
try {
	runtime = await createRuntime(config, existsSync(bundledMigrations) ? bundledMigrations : undefined);
	const needsSetup = !(await runtime.repository.pool.query("SELECT 1 FROM host_owner LIMIT 1")).rowCount;
	runtime.start();
	registerClient(runtime.app, config);
	const { server } = await listen(runtime.app, config, close);
	if (control) {
		try {
			closeControl = await listenControl(runtime.app, config, runtime.sessions);
		} catch (error) {
			server.close();
			throw error;
		}
	}
	process.stdout.write(`Kinema host is listening at ${config.origin}\n`);
	if (needsSetup)
		process.stdout.write(
			`Create the first owner at ${config.origin}/setup. Read setupToken from ${join(config.dataDir, "host-identity.json")} (owner-only file).\n`,
		);
} catch (error) {
	await close();
	throw error;
}
