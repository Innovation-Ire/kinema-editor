import type { HostConfig, LaunchConfig } from "./config.ts";
import { PrivatePostgres, standalonePostgresPaths } from "./db/private-postgres.ts";

export async function startDatabase(
	config: LaunchConfig,
	env: Record<string, string | undefined> = process.env,
): Promise<{ config: HostConfig; stop(): Promise<void> }> {
	if (config.databaseUrl)
		return { config: { ...config, databaseUrl: config.databaseUrl }, stop: async () => {} };
	const database = new PrivatePostgres(await standalonePostgresPaths(env), config.dataDir);
	const databaseUrl = await database.start();
	return { config: { ...config, databaseUrl }, stop: () => database.stop() };
}
