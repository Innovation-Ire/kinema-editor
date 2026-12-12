// Fixed origins and names. Kinema Desktop is the website plus local scratch:
// the window loads the live app; everything local goes through kinema-local://.
import { homedir } from "node:os";
import { join } from "node:path";
import { DESKTOP_ORIGINS } from "../shared/origins.ts";
import { benchHiddenMode } from "./bench-hidden.ts";

export const APP_ORIGIN = DESKTOP_ORIGINS.app;
export const API_ORIGIN = DESKTOP_ORIGINS.api;

/**
 * KINEMA_DESKTOP_DEV_APP_URL: load a Kinema web client served elsewhere (e.g.
 * `pnpm dev`, the e2e smoke's fixture page, the bench's local bundle), treated
 * as a Kinema origin. Honoured by `electron .` (process.defaultApp), and by a
 * packaged build only in fully satisfied bench-hidden mode (the bench runs the
 * packaged app only). A normal packaged launch ignores it.
 */
export function devAppUrlFor(input: {
	defaultApp: boolean;
	env: Record<string, string | undefined>;
	argv: readonly string[];
	platform: string;
	home: string;
}): string | undefined {
	const url = input.env.KINEMA_DESKTOP_DEV_APP_URL;
	if (!url) return undefined;
	if (input.defaultApp) return url;
	const hidden = benchHiddenMode({
		env: input.env,
		argv: input.argv,
		platform: input.platform,
		// Electron's default profile for productName "Kinema"; main.ts checks the real one too.
		defaultUserData: join(input.home, "Library", "Application Support", "Kinema"),
		defaultLocalJson: join(input.home, ".kinema", "local.json"),
	});
	return hidden.kind === "on" ? url : undefined;
}

const devAppUrl = devAppUrlFor({
	defaultApp: !!(process as { defaultApp?: boolean }).defaultApp,
	env: process.env,
	argv: process.argv,
	platform: process.platform,
	home: homedir(),
});
export const DEV_APP_ORIGIN: string | null = devAppUrl ? new URL(devAppUrl).origin : null;
/** What the window opens at first launch. */
export const START_URL = devAppUrl ?? APP_ORIGIN;
/** Where the web client lives in this run (APP_ORIGIN, or the dev override). */
export const WEB_ORIGIN = DEV_APP_ORIGIN ?? APP_ORIGIN;
/** Pages that may run with the bridge. */
export const KINEMA_ORIGINS: readonly string[] = [
	APP_ORIGIN,
	API_ORIGIN,
	...(DEV_APP_ORIGIN ? [DEV_APP_ORIGIN] : []),
];
/** Cloudflare Access sign-in (email code) for APP_ORIGIN happens on this team domain. */
export const ACCESS_ORIGIN = DESKTOP_ORIGINS.access;

export const PARTITION = "persist:kinema";
export const LOCAL_SCHEME = "kinema-local";
export const DEEP_LINK_PROTOCOL = "kinema";
export const MAX_DEEP_LINK_LENGTH = 4096;

/** The web app's video route (src/routes/t/$teamSlug/v/$videoId.tsx); the team is implicit. */
export const TEAM_SLUG = DESKTOP_ORIGINS.teamSlug;
export function cloudVideoUrl(videoId: string): string {
	return `${WEB_ORIGIN}/t/${TEAM_SLUG}/v/${encodeURIComponent(videoId)}`;
}

/** Set at build time from KINEMA_DESKTOP_UPDATE_URL (a Squirrel.Mac JSON feed); empty disables updates. */
declare const __KINEMA_DESKTOP_UPDATE_URL__: string;
export const UPDATE_URL =
	typeof __KINEMA_DESKTOP_UPDATE_URL__ === "string" ? __KINEMA_DESKTOP_UPDATE_URL__ : "";
