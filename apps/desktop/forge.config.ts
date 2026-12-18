import { constants, readFileSync } from "node:fs";
import { access } from "node:fs/promises";
import { join, resolve } from "node:path";
import { FuseV1Options, FuseVersion } from "@electron/fuses";
import { MakerDMG } from "@electron-forge/maker-dmg";
import { MakerZIP } from "@electron-forge/maker-zip";
import { FusesPlugin } from "@electron-forge/plugin-fuses";
import { VitePlugin } from "@electron-forge/plugin-vite";
import type { ForgeConfig } from "@electron-forge/shared-types";
import { buildEnv } from "./src/shared/build-env.ts";

// KINEMA_DESKTOP_BUNDLE_ID (environment or apps/desktop/.env). Changing it makes a
// different app to macOS: new data folder, keychain items and permissions.
const APP_BUNDLE_ID = buildEnv().KINEMA_DESKTOP_BUNDLE_ID?.trim() || "dev.kinema.desktop";

const runtimeTargets = JSON.parse(
	readFileSync(new URL("./runtime-targets.json", import.meta.url), "utf8"),
) as { minimumDeploymentTarget: string };

const distribution = resolve("../../dist");
const config: ForgeConfig = {
	hooks: {
		prePackage: async () => {
			for (const path of [
				"host/main.mjs",
				"host/migrations",
				"editor-client/index.html",
				"tools/manifest.json",
				"tools/postgres/bin/postgres",
				"tools/postgres/bin/initdb",
				"tools/postgres/bin/pg_ctl",
				"tools/ffmpeg/bin/ffmpeg",
				"tools/ffmpeg/bin/ffprobe",
			]) {
				try {
					await access(join(distribution, path), path.includes("/bin/") ? constants.X_OK : constants.R_OK);
				} catch {
					throw new Error(
						`Standalone package incomplete: build/provision dist/${path} before packaging. No tool downloads or system fallback are performed.`,
					);
				}
			}
		},
	},
	packagerConfig: {
		asar: true,
		extendInfo: { LSMinimumSystemVersion: runtimeTargets.minimumDeploymentTarget },
		extraResource: [
			join(distribution, "host"),
			join(distribution, "editor-client"),
			join(distribution, "tools"),
		],
		name: "Kinema",
		executableName: "Kinema",
		appBundleId: APP_BUNDLE_ID,
		appCategoryType: "public.app-category.video",
		protocols: [{ name: "Kinema", schemes: ["kinema"] }],
		// Vite bundles everything into .vite/; nothing from node_modules ships.
		ignore: (file: string) => !!file && !file.startsWith("/.vite") && file !== "/package.json",
		// Ad-hoc signature (no Developer ID, no notarisation): runs on this Mac and,
		// after clearing quarantine, on others. See README "Install".
		osxSign: {
			identity: "-",
			identityValidation: false,
			optionsForFile: () => ({
				entitlements: "assets/entitlements.plist",
				hardenedRuntime: false,
				timestamp: "none",
			}),
		},
	},
	rebuildConfig: {},
	makers: [new MakerZIP({}, ["darwin"]), new MakerDMG({ format: "ULFO", name: "Kinema" }, ["darwin"])],
	plugins: [
		new VitePlugin({
			build: [
				{ entry: "src/main/main.ts", config: "vite.main.config.ts", target: "main" },
				{ entry: "src/host/host.ts", config: "vite.host.config.ts", target: "main" },
				{ entry: "src/preload/preload.ts", config: "vite.preload.config.ts", target: "preload" },
			],
			renderer: [],
			concurrent: 1,
		}),
		new FusesPlugin({
			version: FuseVersion.V1,
			strictlyRequireAllFuses: true,
			[FuseV1Options.RunAsNode]: false,
			[FuseV1Options.EnableCookieEncryption]: true,
			[FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
			[FuseV1Options.EnableNodeCliInspectArguments]: false,
			[FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
			[FuseV1Options.OnlyLoadAppFromAsar]: true,
			[FuseV1Options.LoadBrowserProcessSpecificV8Snapshot]: false,
			[FuseV1Options.GrantFileProtocolExtraPrivileges]: false,
			[FuseV1Options.WasmTrapHandlers]: true,
		}),
	],
};

export default config;
