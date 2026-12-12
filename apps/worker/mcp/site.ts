// Public addresses that the docs, OpenAPI document, MCP tools, error bodies
// and notification links print: the API host (no Cloudflare Access, bearer API
// keys) and the web app (behind Access; where people create API keys). They
// come from the API_ORIGIN and APP_ORIGIN vars when set (a deployment with two
// hostnames sets both), else from the origin of the request being served.

export type Site = { apiOrigin: string; appOrigin: string };

/** For documents generated outside any deployment (scripts/gen-docs.ts). */
export const EXAMPLE_SITE: Site = {
	apiOrigin: "https://kinema-api.example.com",
	appOrigin: "https://kinema.example.com",
};

export const apiBaseUrl = (site: Site) => `${site.apiOrigin}/api`;
export const mcpUrl = (site: Site) => `${site.apiOrigin}/mcp`;

/** A configured origin without trailing slashes; null when unset or blank. */
export function configuredOrigin(value: string | undefined): string | null {
	const trimmed = value?.trim().replace(/\/+$/, "");
	return trimmed ? trimmed : null;
}

/**
 * Requests that /mcp builds in-process (apps/worker/mcp/internal-api.ts) have a
 * placeholder URL; they carry the outer request's site instead. Keyed by the
 * Request object, so nothing from the network can claim one.
 */
const inProcessSites = new WeakMap<Request, Site>();

export function rememberSite(request: Request, site: Site): void {
	inProcessSites.set(request, site);
}

/** The site for a request: the configured origins, else the request's own origin. */
export function siteFor(env: Env, request: Request): Site {
	const known = inProcessSites.get(request);
	if (known) return known;
	const own = new URL(request.url).origin;
	return {
		apiOrigin: configuredOrigin(env.API_ORIGIN) ?? own,
		appOrigin: configuredOrigin(env.APP_ORIGIN) ?? own,
	};
}
