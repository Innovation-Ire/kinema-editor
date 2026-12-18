import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));

export async function generateRoutes(): Promise<void> {
	// Resolve the generator shipped with the pinned router plugin, without a second version.
	const require = createRequire(import.meta.url);
	const pluginRequire = createRequire(require.resolve("@tanstack/router-plugin"));
	const { Generator, getConfig } = await import(
		pathToFileURL(pluginRequire.resolve("@tanstack/router-generator")).href
	);
	const config = getConfig(
		{
			target: "react",
			routesDirectory: "./apps/web/src/routes",
			generatedRouteTree: "./apps/web/src/routeTree.gen.ts",
			autoCodeSplitting: true,
		},
		repositoryRoot,
	);
	await new Generator({ config, root: repositoryRoot }).run();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await generateRoutes();
