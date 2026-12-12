// The Kinema deployment this build wraps: the web app the window loads, its
// API host, the Cloudflare Access team domain that signs people in to it (empty
// with built-in sign-in), and the team slug in its video URLs. Fixed at build
// time (vite.*.config.ts) from KINEMA_DESKTOP_APP_ORIGIN,
// KINEMA_DESKTOP_API_ORIGIN, KINEMA_DESKTOP_ACCESS_ORIGIN and
// KINEMA_DESKTOP_TEAM_SLUG, in the environment or apps/desktop/.env (see
// .env.example). Unset, a local `pnpm dev` server.

export type DesktopOrigins = { app: string; api: string; access: string; teamSlug: string };

export function desktopOriginsFrom(env: Record<string, string | undefined>): DesktopOrigins {
	const pick = (name: string, fallback: string) => env[name]?.trim().replace(/\/+$/, "") || fallback;
	return {
		app: pick("KINEMA_DESKTOP_APP_ORIGIN", "http://localhost:5296"),
		api: pick("KINEMA_DESKTOP_API_ORIGIN", "http://localhost:5296"),
		access: pick("KINEMA_DESKTOP_ACCESS_ORIGIN", ""),
		teamSlug: pick("KINEMA_DESKTOP_TEAM_SLUG", "kinema"),
	};
}

declare const __KINEMA_DESKTOP_ORIGINS__: DesktopOrigins | undefined;

export const DESKTOP_ORIGINS: DesktopOrigins =
	typeof __KINEMA_DESKTOP_ORIGINS__ === "object" ? __KINEMA_DESKTOP_ORIGINS__ : desktopOriginsFrom({});
