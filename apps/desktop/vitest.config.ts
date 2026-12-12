import { defineConfig } from "vitest/config";
import { desktopOriginsFrom } from "./src/shared/origins.ts";

// Unit tests for the main-process helpers and the local host's binding shims.
// Plain Node: nothing here imports electron or the Worker. Tests run as a
// build for a hosted deployment behind Cloudflare Access, at example origins.
export default defineConfig({
	define: {
		__KINEMA_DESKTOP_ORIGINS__: JSON.stringify(
			desktopOriginsFrom({
				KINEMA_DESKTOP_APP_ORIGIN: "https://kinema.example.com",
				KINEMA_DESKTOP_API_ORIGIN: "https://kinema-api.example.com",
				KINEMA_DESKTOP_ACCESS_ORIGIN: "https://example.cloudflareaccess.com",
				KINEMA_DESKTOP_TEAM_SLUG: "acme",
			}),
		),
	},
	test: {
		include: ["test/**/*.test.ts"],
		environment: "node",
		testTimeout: 30_000,
	},
});
