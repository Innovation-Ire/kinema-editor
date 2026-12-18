import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Same entry, styles, design tokens and routes; no Wrangler or Worker runtime.
export default defineConfig({
	root: fileURLToPath(new URL(".", import.meta.url)),
	publicDir: "apps/web/public",
	envPrefix: "KINEMA_EDITOR_PUBLIC_",
	define: {
		"import.meta.env.VITE_API_ORIGIN": JSON.stringify(""),
		"import.meta.env.KINEMA_EDITOR_STANDALONE": JSON.stringify("true"),
	},
	plugins: [
		{
			name: "kinema:no-cloud-media-runtime",
			generateBundle(_options, bundle) {
				for (const output of Object.values(bundle)) {
					if (output.type !== "chunk") continue;
					for (const id of Object.keys(output.modules)) {
						if (/[\\/]node_modules[\\/](?:@mux[\\/]|mux-embed[\\/])/.test(id))
							this.error(`Standalone client cannot bundle Mux playback or analytics: ${id}`);
					}
				}
			},
		},
		tanstackRouter({
			target: "react",
			autoCodeSplitting: false,
			routesDirectory: "./apps/web/src/routes",
			generatedRouteTree: "./apps/web/src/routeTree.gen.ts",
		}),
		react(),
		tailwindcss(),
	],
	build: { outDir: "dist/editor-client", emptyOutDir: true, sourcemap: false },
});
