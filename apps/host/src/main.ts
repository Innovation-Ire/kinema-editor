import { existsSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";
import { readConfig } from "./config.ts";
import { createRuntime } from "./runtime.ts";
import { listen, registerClient } from "./server.ts";

const config = await readConfig();
const bundledMigrations = fileURLToPath(new URL("./migrations/", import.meta.url));
const runtime = await createRuntime(config, existsSync(bundledMigrations) ? bundledMigrations : undefined);
try {
	runtime.start();
	registerClient(runtime.app, config);
	await listen(runtime.app, config, () => runtime.close());
	process.stdout.write(`Kinema host is listening at ${config.origin}\n`);
} catch (error) {
	await runtime.close();
	throw error;
}
