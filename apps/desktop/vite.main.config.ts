import { defineConfig } from "vite";
import { buildEnv } from "./src/shared/build-env.ts";
import { desktopOriginsFrom } from "./src/shared/origins.ts";

export default defineConfig({
	define: {
		__KINEMA_DESKTOP_ORIGINS__: JSON.stringify(desktopOriginsFrom(buildEnv())),
		__KINEMA_DESKTOP_UPDATE_URL__: JSON.stringify(buildEnv().KINEMA_DESKTOP_UPDATE_URL?.trim() ?? ""),
	},
	build: {
		emptyOutDir: false,
		minify: true,
		outDir: ".vite/main",
		sourcemap: false,
	},
});
