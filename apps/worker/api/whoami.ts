// GET /api/whoami: the caller, its team, key, effective scopes and
// constraints. Needs no scope. MCP calls it on every request, so it stays at
// no query of its own: authentication loads the key, its user and the team in
// one round trip (apps/worker/auth.ts).
import { Hono } from "hono";
import type { WhoAmIResponse } from "#shared/api.ts";
import { currentTeam } from "../bootstrap.ts";
import type { TeamRow } from "../db/client.ts";
import type { AppEnv, Principal } from "../http.ts";
import { sortScopes } from "./key-scope.ts";
import { toApiKey } from "./keys.ts";
import { toUser } from "./mappers.ts";

export const whoamiRoutes = new Hono<AppEnv>();

/** The whoami body for a principal (also built in-process by /mcp, without a request). */
export function whoamiOf(principal: Principal, team: TeamRow): WhoAmIResponse {
	const key = principal.key;
	return {
		user: toUser(principal.user),
		team: { id: team.id, name: team.name, slug: team.slug },
		via: key ? "api_key" : principal.viaSession ? "session" : "access",
		key: key ? toApiKey(key, principal.user) : null,
		effectiveScopes: sortScopes(principal.effectiveScopes),
		constraints: principal.constraints,
	};
}

whoamiRoutes.get("/whoami", async (c) => {
	const team = await currentTeam(c.get("db"));
	return c.json<WhoAmIResponse>(whoamiOf(c.get("principal"), team));
});
