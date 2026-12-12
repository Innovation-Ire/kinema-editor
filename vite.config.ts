import { existsSync, readFileSync } from "node:fs";
import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { experimental_readRawConfig } from "wrangler";

// Phosphor's per-icon modules (@phosphor-icons/react 2.x, dist/defs/<Name>.es.js)
// hold all six weights in one `new Map([["bold", …], ["duotone", …], …])`.
// The app draws only regular, bold and fill (GlyphWeight,
// apps/web/src/components/icons/phosphor-drawn.tsx), so the build drops the other
// three entries. The kept entries are left byte for byte, so those weights
// render exactly as before. A module that isn't in that shape fails the build
// rather than shipping an icon with a missing weight.
const PHOSPHOR_DEFS = /[\\/]@phosphor-icons[\\/]react[\\/]dist[\\/]defs[\\/][^\\/]+\.es\.js$/;
const PHOSPHOR_WEIGHTS = ["bold", "duotone", "fill", "light", "regular", "thin"];
const PHOSPHOR_UNUSED = new Set(["duotone", "light", "thin"]);

export function stripPhosphorWeights(code: string, id: string): string {
	const fail = (why: string) => new Error(`phosphor weights: ${id}: ${why}`);
	const open = code.indexOf("new Map([");
	if (open === -1 || code.indexOf("new Map([", open + 1) !== -1) throw fail("expected one `new Map([`");
	// Top-level [name, element] entries of the Map's array, skipping strings.
	const entries: { name: string; start: number; end: number }[] = [];
	let depth = 0;
	let start = -1;
	let i = open + "new Map([".length;
	for (; i < code.length; i++) {
		const c = code[i];
		if (c === '"' || c === "'") {
			const close = code.indexOf(c, i + 1);
			if (close === -1) throw fail("unterminated string");
			i = close;
		} else if (c === "[" || c === "(" || c === "{") {
			if (depth === 0 && c === "[") start = i;
			depth++;
		} else if (c === "]" || c === ")" || c === "}") {
			if (depth === 0) break;
			depth--;
			if (depth === 0 && c === "]") {
				const name = /^\[\s*"(\w+)"\s*,/.exec(code.slice(start, i + 1))?.[1];
				if (!name) throw fail("an entry doesn't start with its weight's name");
				entries.push({ name, start, end: i + 1 });
			}
		}
	}
	const names = entries.map((entry) => entry.name).sort();
	if (names.join() !== PHOSPHOR_WEIGHTS.join())
		throw fail(`expected the six weights, found ${names.join(", ")}`);
	const kept = entries.filter((entry) => !PHOSPHOR_UNUSED.has(entry.name));
	return `${code.slice(0, open)}new Map([\n  ${kept.map((entry) => code.slice(entry.start, entry.end)).join(",\n  ")}\n${code.slice(i)}`;
}

function phosphorWeights(): Plugin {
	return {
		name: "kinema:phosphor-weights",
		apply: "build",
		transform: {
			filter: { id: PHOSPHOR_DEFS },
			handler(code, id) {
				return { code: stripPhosphorWeights(code, id), map: null };
			},
		},
	};
}

// Route preloads. A cold load runs the entry, which then finds the route's
// chunks (TanStack's code-split components) and only then starts fetching
// them; the video route then starts the player chunk (Mux Video + hls.js,
// the biggest one). On a slow link that is two round trips and most of the
// page's bytes after the entry. This writes a tiny inline script into
// index.html that matches location.pathname against every route file's URL
// pattern and adds <link rel="modulepreload"> for that route's chunks (and
// their static imports) and, for routes whose loader starts it, the player,
// so they download alongside the entry. Player routes also preconnect to
// Mux's stream and image hosts.
const ROUTES_DIR = "/apps/web/src/routes/";
/** The player chunk, which a route's loader starts at once when it calls loadPlayerSurface(). */
const PLAYER_MODULE = /[\\/]player-surface\.tsx$/;
const STARTS_PLAYER = /\bloadPlayerSurface\(/;
const MUX_ORIGINS = ["https://stream.mux.com", "https://image.mux.com"];

/** The URL pattern a TanStack file route serves: "t/$teamSlug/v/$videoId/index.tsx" -> ^/t/[^/]+/v/[^/]+/?$. */
export function routeFilePattern(file: string, isLayout: boolean): string | null {
	const parts = file.replace(/\.tsx?$/, "").split("/");
	if (parts.some((part) => part.startsWith("_") || part.startsWith("-") || part.includes("("))) return null;
	if (parts.at(-1) === "index" || parts.at(-1) === "route") parts.pop();
	if (parts[0] === "__root") return null;
	const segments = parts.map((part) =>
		part === "$" ? ".*" : part.startsWith("$") ? "[^/]+" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
	);
	const path = segments.length ? `/${segments.join("/")}` : "";
	return isLayout ? `^${path}(?:/|$)` : `^${path}/?$`;
}

type PreloadRoute = { pattern: string; files: string[]; mux: boolean };

// Escape the HTML parser's tag opener even inside a JavaScript string literal.
function scriptJson(value: readonly unknown[]): string {
	return JSON.stringify(value).replaceAll("<", "\\u003c");
}

/** The inline script: a file table, then [pattern, file indexes, preconnect to Mux] per route. */
export function routePreloadScript(routes: PreloadRoute[]): string {
	const table = [...new Set(routes.flatMap((r) => r.files))];
	const index = new Map(table.map((file, i) => [file, i]));
	const data = scriptJson(routes.map((r) => [r.pattern, r.files.map((f) => index.get(f)), r.mux ? 1 : 0]));
	return `(()=>{try{const t=${scriptJson(table)},p=location.pathname,h=document.head,a=(r,u,c)=>{const l=document.createElement("link");l.rel=r;l.href=u;if(c)l.crossOrigin="";h.appendChild(l);return l};let m=0;const s=new Set();for(const[x,f,v]of ${data})if(new RegExp(x).test(p)){for(const i of f)s.add(t[i]);m|=v}for(const u of s)u.endsWith(".css")?a("preload",u).as="style":a("modulepreload",u);if(m)for(const o of ${scriptJson(MUX_ORIGINS)})a("preconnect",o,1)}catch{}})();`;
}

function routePreloads(): Plugin {
	return {
		name: "kinema:route-preloads",
		apply: "build",
		transformIndexHtml: {
			order: "post",
			handler(html, ctx) {
				const bundle = ctx.bundle;
				if (!bundle) return html;
				const chunks = Object.values(bundle).filter((out) => out.type === "chunk");
				const byFile = new Map(chunks.map((chunk) => [chunk.fileName, chunk]));
				const entry = chunks.find((chunk) => chunk.isEntry);
				if (!entry) return html;
				const closure = (start: string[]) => {
					const seen = new Set<string>();
					const visit = (file: string) => {
						if (seen.has(file)) return;
						seen.add(file);
						for (const next of byFile.get(file)?.imports ?? []) visit(next);
					};
					for (const file of start) visit(file);
					return seen;
				};
				const inEntry = closure([entry.fileName]);
				const player = chunks.find((chunk) =>
					chunk.moduleIds.some((moduleId) => PLAYER_MODULE.test(moduleId)),
				);
				const routeFiles = new Set(
					chunks.flatMap((chunk) =>
						chunk.facadeModuleId?.includes(ROUTES_DIR)
							? [chunk.facadeModuleId.split(ROUTES_DIR)[1]?.split("?")[0] ?? ""]
							: [],
					),
				);
				const routes = new Map<string, PreloadRoute>();
				for (const chunk of chunks) {
					const id = chunk.facadeModuleId;
					if (!id?.includes(ROUTES_DIR) || !id.includes("tsr-split")) continue;
					const file = id.slice(id.indexOf(ROUTES_DIR) + ROUTES_DIR.length).split("?")[0] ?? "";
					const stem = file.replace(/\.tsx?$/, "");
					const isLayout =
						file.endsWith("/route.tsx") || [...routeFiles].some((other) => other.startsWith(`${stem}/`));
					const pattern = routeFilePattern(file, isLayout);
					if (!pattern) continue;
					const startsPlayer =
						player !== undefined && STARTS_PLAYER.test(readFileSync(id.split("?")[0] ?? "", "utf8"));
					const all = closure([chunk.fileName, ...(startsPlayer ? [player.fileName] : [])]);
					const files: string[] = [];
					for (const f of all) {
						if (inEntry.has(f)) continue;
						files.push(`/${f}`);
						for (const css of byFile.get(f)?.viteMetadata?.importedCss ?? []) files.push(`/${css}`);
					}
					const route = routes.get(pattern) ?? { pattern, files: [], mux: false };
					route.files.push(...files.filter((f) => !route.files.includes(f)));
					route.mux ||= player !== undefined && all.has(player.fileName);
					routes.set(pattern, route);
				}
				if (!routes.size) throw new Error("route preloads: no code-split route chunks found");
				return {
					html,
					tags: [{ tag: "script", children: routePreloadScript([...routes.values()]), injectTo: "head" }],
				};
			},
		},
	};
}

// A deployment's own Worker settings (routes, the D1 database_id, placement,
// vars), kept out of git. Merged over wrangler.jsonc here, so `vite build`
// writes them into dist/kinema/wrangler.json, which `wrangler deploy` uses.
// Absent: the build is deployment-neutral. See wrangler.deploy.example.jsonc
// and docs/deploy.md.
const DEPLOY_CONFIG = "wrangler.deploy.jsonc";
const deploy = existsSync(DEPLOY_CONFIG)
	? experimental_readRawConfig({ config: DEPLOY_CONFIG }).rawConfig
	: {};

// The SPA's API host (apps/web/src/components/developer/format.ts): VITE_API_ORIGIN, else the deployment's API_ORIGIN.
const deployApiOrigin = deploy.vars?.API_ORIGIN;
if (!process.env.VITE_API_ORIGIN && typeof deployApiOrigin === "string" && deployApiOrigin) {
	process.env.VITE_API_ORIGIN = deployApiOrigin;
}

export default defineConfig({
	publicDir: "apps/web/public",
	plugins: [
		// Must run before the React plugin.
		tanstackRouter({
			target: "react",
			autoCodeSplitting: true,
			routesDirectory: "./apps/web/src/routes",
			generatedRouteTree: "./apps/web/src/routeTree.gen.ts",
		}),
		react(),
		tailwindcss(),
		phosphorWeights(),
		routePreloads(),
		cloudflare({
			config: (config) => {
				const { $schema: _, vars, d1_databases, ...rest } = deploy;
				Object.assign(config, rest);
				if (vars) config.vars = { ...config.vars, ...vars };
				// Matched by binding: the deployment adds its database_id to the D1 binding in wrangler.jsonc.
				for (const override of d1_databases ?? []) {
					const db = config.d1_databases.find((d) => d.binding === override.binding);
					if (!db) throw new Error(`${DEPLOY_CONFIG}: wrangler.jsonc has no D1 binding ${override.binding}.`);
					Object.assign(db, override);
				}
			},
		}),
	],
});
