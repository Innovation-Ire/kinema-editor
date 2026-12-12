import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Two projects. Worker tests run inside workerd with local D1/R2/DO bindings from
// wrangler.jsonc. They must never call real Mux or R2 endpoints: mock fetch.
export default defineConfig(async () => {
	const migrations = await readD1Migrations("./migrations");
	return {
		test: {
			projects: [
				{
					plugins: [
						cloudflareTest({
							wrangler: { configPath: "./wrangler.jsonc" },
							// AI and Vectorize are remote-only bindings; tests inject fakes (media-index tests)
							// and must never open a remote session or spend on real calls.
							remoteBindings: false,
							miniflare: {
								bindings: {
									TEST_MIGRATIONS: migrations,
									// Access mode with the localhost dev identity, as before built-in
									// sign-in existed. Built-in sign-in tests override AUTH_MODE per call.
									AUTH_MODE: "access",
									DEV_ACCESS_EMAIL: "tester@example.com",
									ADMIN_EMAILS: "admin@example.com",
									ACCESS_TEAM_DOMAIN: "",
									ACCESS_AUD: "",
									// Fixed public origins, so docs, error links and QC callbacks are predictable.
									API_ORIGIN: "https://kinema-api.example.com",
									APP_ORIGIN: "https://kinema.example.com",
								},
							},
						}),
					],
					test: {
						name: "worker",
						include: ["apps/worker/**/*.test.ts"],
						setupFiles: ["./apps/worker/test/apply-migrations.ts"],
					},
				},
				// The web app's pure tests (no DOM, no bindings) run in plain Node.
				{
					test: {
						name: "web",
						include: ["apps/web/src/**/*.test.ts"],
						environment: "node",
					},
				},
			],
		},
	};
});
