// Bench-hidden mode (KINEMA_DESKTOP_BENCH_HIDDEN=1): the bench launches the app
// with this flag so it never shows a window, never takes focus and never shows
// a Dock icon on the user's screen. Nothing user-facing sets it. It is only
// honoured together with a throwaway profile and local.json, and with AppKit's
// window restoration off; otherwise the app refuses to start rather than run
// visibly (or signal the user's own instance through the single-instance lock).
import { isAbsolute, resolve } from "node:path";

export const BENCH_HIDDEN_ENV = "KINEMA_DESKTOP_BENCH_HIDDEN";
/** Written to stderr (synchronously) as soon as the mode is on, before Chromium starts its DevTools server. */
export const BENCH_HIDDEN_ACK = "[kinema] bench-hidden: on";
/** Written to stderr on the window's ready-to-show, which is where the app would otherwise show it. */
export const BENCH_HIDDEN_READY = "[kinema] bench-hidden: ready-to-show";

export type BenchHidden = { kind: "off" } | { kind: "on" } | { kind: "refuse"; reason: string };

export function benchHiddenMode(input: {
	env: Record<string, string | undefined>;
	argv: readonly string[];
	platform: string;
	/** app.getPath("userData") before any override: the user's profile. */
	defaultUserData: string;
	/** ~/.kinema/local.json: the user's agents' file. */
	defaultLocalJson: string;
}): BenchHidden {
	const value = input.env[BENCH_HIDDEN_ENV];
	if (value === undefined || value === "" || value === "0") return { kind: "off" };
	if (value !== "1")
		return { kind: "refuse", reason: `${BENCH_HIDDEN_ENV} must be 1 or 0, not ${JSON.stringify(value)}` };
	const userData = input.env.KINEMA_DESKTOP_USER_DATA;
	if (!userData || !isAbsolute(userData))
		return {
			kind: "refuse",
			reason: "needs KINEMA_DESKTOP_USER_DATA (an absolute path to a throwaway profile)",
		};
	if (resolve(userData) === resolve(input.defaultUserData))
		return { kind: "refuse", reason: "KINEMA_DESKTOP_USER_DATA is the default profile" };
	const localJson = input.env.KINEMA_LOCAL_JSON;
	if (!localJson || !isAbsolute(localJson))
		return { kind: "refuse", reason: "needs KINEMA_LOCAL_JSON (an absolute path to a throwaway file)" };
	if (resolve(localJson) === resolve(input.defaultLocalJson))
		return { kind: "refuse", reason: "KINEMA_LOCAL_JSON is the default ~/.kinema/local.json" };
	if (input.platform === "darwin") {
		const i = input.argv.indexOf("-ApplePersistenceIgnoreState");
		if (i < 0 || input.argv[i + 1] !== "YES")
			return {
				kind: "refuse",
				reason: "needs -ApplePersistenceIgnoreState YES (otherwise AppKit may open a reopen-windows alert)",
			};
	}
	return { kind: "on" };
}

/** Card offload under test, bench-hidden only: the folder to watch for cards instead of /Volumes. */
export const BENCH_OFFLOAD_VOLUMES_ENV = "KINEMA_DESKTOP_BENCH_OFFLOAD_VOLUMES";
/** With it, an optional loopback server (http://127.0.0.1:<port>) to upload to instead of the cloud. */
export const BENCH_OFFLOAD_SERVER_ENV = "KINEMA_DESKTOP_BENCH_OFFLOAD_SERVER";

export type BenchOffload = { volumesRoot: string; server: string | null };

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * Card offload in bench-hidden mode, for verifying it end to end in the
 * packaged app without anything on screen. Detection watches a scratch mount
 * root (disk images attached with `hdiutil attach -nobrowse -mountroot`)
 * instead of /Volumes, so no real drive is read; notifications stay off (main.ts
 * posts them only outside bench-hidden mode); uploads go to a loopback server
 * when one is given. Null unless bench-hidden mode is fully on, the root is an
 * absolute path outside /Volumes and any server is plain http on loopback.
 */
export function benchOffload(input: {
	hidden: BenchHidden;
	env: Record<string, string | undefined>;
}): BenchOffload | null {
	if (input.hidden.kind !== "on") return null;
	const root = input.env[BENCH_OFFLOAD_VOLUMES_ENV];
	if (!root || !isAbsolute(root)) return null;
	const volumesRoot = resolve(root);
	if (volumesRoot === "/" || volumesRoot === "/Volumes" || volumesRoot.startsWith("/Volumes/")) return null;
	const raw = input.env[BENCH_OFFLOAD_SERVER_ENV];
	if (!raw) return { volumesRoot, server: null };
	const url = URL.parse(raw);
	if (!url || url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname)) return null;
	return { volumesRoot, server: url.origin };
}
