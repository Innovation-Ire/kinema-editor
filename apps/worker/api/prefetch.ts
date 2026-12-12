// Folding authentication into the request's first D1 batch (hot GET routes).
//
// A request used to pay one D1 round trip for authentication (the key, its
// owner and the team; or the Access user upsert) and then one for the
// route's first wave. On prod each trip is ~20 ms from the placed Worker, so
// for the hot reads the auth trip was half the server time.
//
// A hot route is written as a plan: it adds its first wave's queries to a
// Wave and returns the step that shapes the response. For a hot route,
// apps/worker/auth.ts plans the route into the same Wave as its auth reads, so
// both go in one db.batch. Before the caller is known, the plan reads
// through a gate (an SQL condition true only for a caller allowed to read):
//
// - the team id the plan reads by is a scalar subquery that is NULL unless
//   the gate holds, and so is a path id (`input.id(videoId)`); every read is
//   keyed by one of them, or ANDs `input.gate` itself (team.get's member
//   count). A forged, revoked or expired key, a removed user, and a key with
//   folder, kind or IP limits or without the route's scopes read nothing;
// - the auth query selects the same gate, and the JS checks stay the
//   decision: the prefetched result is used only when every check passed,
//   the gate held and the principal has no constraints and the plan's scopes
//   (keepPrefetch). Otherwise it is dropped and the handler runs the plan
//   again for the real principal, after authentication, as before.
//
// /mcp folds the same way: for a tools/call whose first /api call is known
// from its arguments and is a hot GET (isHotRoute), that call is sent first
// with the caller's key and authenticates /mcp here (apps/worker/mcp/routes.ts).
//
// Not prefetched: built-in sessions (Better Auth reads its session itself),
// the rest of an MCP request's in-process calls (already authenticated), a
// request whose plan needs a read before its first wave (videos.list?linkedTo),
// and a request whose plan throws before any read (an invalid query: the handler then
// answers it after authentication, so a caller without credentials still
// gets 401 first). If the folded batch itself fails (a gated statement past
// D1's 100 bound parameters), the auth reads run alone and the route as before.
import type { SQL } from "drizzle-orm";
import { sql } from "drizzle-orm";
import type { Context, Handler } from "hono";
import type { Scope } from "#shared/api.ts";
import { currentTeam } from "../bootstrap.ts";
import type { Db } from "../db/client.ts";
import { Wave } from "../db/wave.ts";
import type { AppEnv } from "../http.ts";
import { matchOperation } from "./enforce.ts";
import { principalIsConstrained, type Viewer } from "./key-scope.ts";

/** Builds the response once the wave has run. */
export type Shape = () => Response | Promise<Response>;

export type PlanInput = {
	db: Db;
	/** The route's path parameters. */
	params: Record<string, string>;
	/** Who the reads are for: the principal, or in a prefetch an unconstrained viewer with the route's scopes. */
	viewer: Viewer;
	/** The caller's team id; in a prefetch, a scalar subquery that is NULL unless the gate holds. */
	teamId: () => Promise<string | SQL>;
	/** A path id to read by: the id itself, or in a prefetch a scalar subquery that is NULL unless the gate holds. */
	id: (value: string) => string | SQL;
	/** In a prefetch, the gate, for reads keyed by neither teamId nor `id` (AND it in). undefined otherwise. */
	gate: SQL | undefined;
	/** True while planning before authentication. */
	prefetch: boolean;
};

export type HotRoute = {
	/** Scopes the plan reads with beyond the operation's own (videos.get: comments:read for expand=comments). */
	extraScopes?: (c: Context<AppEnv>) => Scope[];
	/**
	 * Adds the route's first wave and returns its shaping step. In a prefetch
	 * it must not await any D1 read (return null when this request needs one).
	 */
	plan: (c: Context<AppEnv>, wave: Wave, input: PlanInput) => Promise<Shape | null>;
};

/** A hot route matched for this request, with the scopes its reads need. */
export type HotMatch = { op: string; route: HotRoute; params: Record<string, string>; scopes: Scope[] };

/** A planned route whose wave ran with the auth reads. */
export type Prefetched = { op: string; shape: Shape; scopes: readonly Scope[] };

const HOT_ROUTES = new Map<string, HotRoute>();

/**
 * Registers a hot route (by operation id) and returns its handler: the
 * prefetched result when apps/worker/auth.ts kept one, else the plan run now.
 */
export function hotRoute(op: string, route: HotRoute): Handler<AppEnv> {
	HOT_ROUTES.set(op, route);
	return async (c) => {
		const prefetched = c.var.prefetched;
		if (prefetched?.op === op) return prefetched.shape();
		const db = c.var.db;
		const wave = new Wave(db);
		const shape = await route.plan(c, wave, {
			db,
			params: c.req.param() as Record<string, string>,
			viewer: c.var.principal,
			teamId: async () => (await currentTeam(db)).id,
			id: (value) => value,
			gate: undefined,
			prefetch: false,
		});
		if (!shape) throw new Error(`${op}: plan returned nothing outside a prefetch`);
		await wave.run();
		return shape();
	};
}

/** Whether a request to this /api path is for a hot route (/mcp sends such a first call to authenticate). */
export function isHotRoute(method: string, path: string): boolean {
	if (method !== "GET" && method !== "HEAD") return false;
	const match = matchOperation(method, path);
	return match !== null && HOT_ROUTES.has(match.op.id);
}

/** The hot route this request is for, or null (not a GET, not hot, or its scopes can't be read). */
export function hotRouteFor(c: Context<AppEnv>): HotMatch | null {
	if (c.req.method !== "GET" && c.req.method !== "HEAD") return null;
	const match = matchOperation(c.req.method, c.req.path);
	const route = match ? HOT_ROUTES.get(match.op.id) : undefined;
	if (!match || !route) return null;
	try {
		const extra = route.extraScopes?.(c) ?? [];
		const scopes = [...new Set([...(match.op.scope ? [match.op.scope] : []), ...extra])];
		return { op: match.op.id, route, params: match.params, scopes };
	} catch {
		return null; // an invalid query: the handler answers it after authentication
	}
}

/**
 * The auth reads and, for a hot route, its first wave, in one db.batch.
 * `gate` is the caller's gate (null when there is no hot route). Returns the
 * auth reads' getter and the prefetched route, if it was planned.
 */
export async function firstWave<A>(
	c: Context<AppEnv>,
	db: Db,
	hot: HotMatch | null,
	gate: SQL | null,
	authReads: (wave: Wave) => () => A,
): Promise<{ auth: () => A; prefetched: Prefetched | null }> {
	if (hot && gate) {
		const wave = new Wave(db);
		const auth = authReads(wave);
		const shape = await planGated(c, wave, hot, gate);
		if (shape) {
			try {
				await wave.run();
				return { auth, prefetched: { op: hot.op, shape, scopes: hot.scopes } };
			} catch {
				// Something only the folded batch hits (each use of the gate binds its
				// values again, so a long id list can pass D1's 100 parameters per
				// statement): retry as before; the route's own errors surface there.
			}
		}
	}
	// No hot route, its plan can't run yet, or the folded batch failed: the auth reads alone, as before.
	const wave = new Wave(db);
	const auth = authReads(wave);
	await wave.run();
	return { auth, prefetched: null };
}

async function planGated(c: Context<AppEnv>, wave: Wave, hot: HotMatch, gate: SQL): Promise<Shape | null> {
	try {
		return await hot.route.plan(c, wave, {
			db: c.var.db,
			params: hot.params,
			viewer: { constraints: null, effectiveScopes: new Set(hot.scopes) },
			teamId: async () => sql`(select id from teams where ${gate} order by created_at, id limit 1)`,
			id: (value) => sql`(select ${value} where ${gate})`,
			gate,
			prefetch: true,
		});
	} catch {
		return null;
	}
}

/**
 * After authentication succeeded and set the principal: keeps the prefetched
 * route when the gate held (`gateHeld`, read in the same batch) and the
 * principal is one the plan assumed (no folder, kind or IP limits, and every
 * scope it read with). Otherwise the handler plans again.
 */
export function keepPrefetch(c: Context<AppEnv>, prefetched: Prefetched | null, gateHeld: boolean): void {
	if (!prefetched || !gateHeld) return;
	const principal = c.var.principal;
	if (principalIsConstrained(principal) || principal.constraints?.allowedIps) return;
	if (!prefetched.scopes.every((scope) => principal.effectiveScopes.has(scope))) return;
	c.set("prefetched", prefetched);
}

/** A JSON-text column, or `{}` when it isn't valid JSON (json_extract would fail the batch). */
function jsonText(column: SQL): SQL {
	return sql`(case when json_valid(${column}) then ${column} else '{}' end)`;
}

/**
 * An API key's gate: the key exists with this hash (and id, for an old-format
 * token), is enabled and unexpired at `now`, its owner exists and wasn't
 * removed, it has no folder, kind or IP limits, and it holds every scope.
 */
export function apiKeyGate(
	hash: string,
	legacyId: string | null,
	now: number,
	scopes: readonly Scope[],
): SQL {
	const meta = jsonText(sql.raw("g.metadata"));
	const permissions = jsonText(sql.raw("g.permissions"));
	const conditions: SQL[] = [
		sql`g.key = ${hash}`,
		sql`g.enabled = 1`,
		sql`(g.expires_at is null or g.expires_at > ${now})`,
		sql`gu.removed_at is null`,
		sql`json_extract(${meta}, '$.folderIds') is null`,
		sql`json_extract(${meta}, '$.videoKinds') is null`,
		sql`json_extract(${meta}, '$.allowedIps') is null`,
	];
	if (legacyId !== null) conditions.push(sql`g.id = ${legacyId}`);
	for (const scope of scopes) {
		const [area, verb] = scope.split(":") as [string, string];
		conditions.push(
			sql`exists (select 1 from json_each(${permissions}, ${`$.${area}`}) where value = ${verb})`,
		);
	}
	return sql`exists (select 1 from apikeys g join users gu on gu.id = g.reference_id where ${sql.join(conditions, sql` and `)})`;
}

/** An Access identity's gate: its users row exists and wasn't removed (Access users have no limits). */
export function accessGate(email: string): SQL {
	return sql`exists (select 1 from users gu where gu.email = ${email} and gu.removed_at is null)`;
}
