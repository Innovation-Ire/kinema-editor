// The local host bundle: src/host/host.ts plus the real Worker (../worker),
// its shared code (../../shared) and its dependencies, in one file for an
// Electron utilityProcess. Build-time inputs from the repo: every
// migrations/*.sql and wrangler.jsonc.
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";
import { parseJsonc } from "./src/host/jsonc.ts";
import { buildEnv } from "./src/shared/build-env.ts";
import { desktopOriginsFrom } from "./src/shared/origins.ts";

const repo = resolve(__dirname, "../..");

function kinemaVirtualModules(): Plugin {
	const ids: Record<string, () => string> = {
		"virtual:kinema-migrations": () => {
			const dir = resolve(repo, "migrations");
			const migrations = readdirSync(dir)
				.filter((f) => f.endsWith(".sql"))
				.sort()
				.map((f) => [f.replace(/\.sql$/, ""), readFileSync(resolve(dir, f), "utf8")]);
			return `export default ${JSON.stringify(migrations)};`;
		},
		"virtual:kinema-wrangler": () => {
			const config = parseJsonc(readFileSync(resolve(repo, "wrangler.jsonc"), "utf8"));
			return `export default ${JSON.stringify(config)};`;
		},
	};
	return {
		name: "kinema-virtual-modules",
		resolveId(id) {
			return id in ids ? `\0${id}` : null;
		},
		load(id) {
			const make = id.startsWith("\0") ? ids[id.slice(1)] : undefined;
			if (!make) return null;
			if (id === "\0virtual:kinema-migrations") this.addWatchFile(resolve(repo, "migrations"));
			return make();
		},
	};
}

export default defineConfig({
	plugins: [kinemaVirtualModules()],
	resolve: {
		alias: [
			{ find: /^kinema-worker\//, replacement: `${resolve(repo, "apps/worker")}/` },
			{ find: /^kinema-shared\//, replacement: `${resolve(repo, "shared")}/` },
			{ find: /^#worker\//, replacement: `${resolve(repo, "apps/worker")}/` },
			{ find: /^#shared\//, replacement: `${resolve(repo, "shared")}/` },
			{
				find: /^cloudflare:workers$/,
				replacement: resolve(__dirname, "src/host/stubs/cloudflare-workers.ts"),
			},
		],
		conditions: ["node", "import", "module", "default"],
	},
	define: {
		// As in `vite build` of the Worker: compiles the Access dev bypass out (apps/worker/auth.ts).
		"import.meta.env.DEV": "false",
		__KINEMA_DESKTOP_ORIGINS__: JSON.stringify(desktopOriginsFrom(buildEnv())),
	},
	build: {
		emptyOutDir: false,
		minify: true,
		outDir: ".vite/host",
		sourcemap: false,
		rollupOptions: {
			external: ["node:sqlite", "electron"],
			output: { codeSplitting: false },
		},
	},
});
