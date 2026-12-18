import { access, cp, readdir } from "node:fs/promises";
import { builtinModules } from "node:module";
import { resolve } from "node:path";
import { build } from "vite";
import { generateRoutes, repositoryRoot } from "./generate-routes.ts";

const mode = process.argv[2] ?? "all";
if (!["all", "client", "host"].includes(mode)) throw new Error("Usage: build.ts [all|client|host]");
if (mode !== "host") {
	await generateRoutes();
	await build({ configFile: resolve(repositoryRoot, "vite.editor.config.ts") });
}
if (mode !== "client") {
	const entry = resolve(repositoryRoot, "apps/host/src/main.ts");
	await access(entry);
	const migrations = resolve(repositoryRoot, process.env.KINEMA_MIGRATIONS_SOURCE || "apps/host/migrations");
	const migrationFiles = await readdir(migrations, { recursive: true });
	if (!migrationFiles.some((path) => path.endsWith(".sql")))
		throw new Error(
			`No PostgreSQL SQL migrations found in ${migrations}; refusing an incomplete host bundle.`,
		);
	await build({
		configFile: false,
		root: repositoryRoot,
		publicDir: false,
		plugins: [
			{
				name: "kinema:no-cloudflare-runtime",
				resolveId(id) {
					if (id.startsWith("cloudflare:") || id === "agents" || id.startsWith("agents/"))
						throw new Error(`Standalone host cannot bundle Cloudflare runtime import: ${id}`);
					return null;
				},
			},
		],
		ssr: { noExternal: true },
		build: {
			ssr: entry,
			target: "node22",
			outDir: "dist/host",
			emptyOutDir: true,
			minify: false,
			sourcemap: true,
			rollupOptions: {
				external: [...builtinModules, ...builtinModules.map((name) => `node:${name}`)],
				output: { format: "es", entryFileNames: "main.mjs", inlineDynamicImports: true },
			},
		},
	});
	await cp(migrations, resolve(repositoryRoot, "dist/host/migrations"), { recursive: true });
}
