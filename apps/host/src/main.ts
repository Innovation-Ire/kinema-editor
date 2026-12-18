import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readConfig } from "./config.ts";
import { HostError } from "./db/repository.ts";
import { createRuntime } from "./runtime.ts";
import { listen, registerClient } from "./server.ts";

const config = await readConfig();
const bundledMigrations = fileURLToPath(new URL("./migrations/", import.meta.url));
const runtime = await createRuntime(config, existsSync(bundledMigrations) ? bundledMigrations : undefined);
try {
	runtime.start(async () => {
		throw new HostError(
			"model_disconnected",
			"Connect ChatGPT on this host before requesting the agent.",
			409,
		);
	});
	registerClient(runtime.app, config);
	await listen(runtime.app, config, () => runtime.close());
	console.info(`Kinema host is listening at ${config.origin}`);
} catch (error) {
	await runtime.close();
	throw error;
}
