// First-run setup. Kinema starts with one team; GET /api/whoami and
// GET /api/team make sure it exists. Its name and slug come from the
// DEFAULT_TEAM_NAME and DEFAULT_TEAM_SLUG vars, and matter only when the
// database has no team yet: an existing team is never renamed or duplicated.
import { asc, sql } from "drizzle-orm";
import type { Db, TeamRow } from "./db/client.ts";
import { teams } from "./db/schema.ts";
import { newId } from "./http.ts";

type TeamVars = Partial<Pick<Env, "DEFAULT_TEAM_NAME" | "DEFAULT_TEAM_SLUG">>;

/** The team to create in an empty database: DEFAULT_TEAM_NAME / DEFAULT_TEAM_SLUG, else Kinema / kinema. */
export function defaultTeam(vars: TeamVars) {
	return {
		name: vars.DEFAULT_TEAM_NAME?.trim() || "Kinema",
		slug: vars.DEFAULT_TEAM_SLUG?.trim() || "kinema",
	};
}

/**
 * Idempotent: inserts the default team unless a team exists. Reads first so
 * the common case (team already there) doesn't write to D1.
 */
export async function ensureDefaultTeam(db: Db, team?: { name: string; slug: string }): Promise<void> {
	const existing = await db.select({ id: teams.id }).from(teams).limit(1).get();
	if (existing) return;
	// Imported here, not at the top: scripts (bun scripts/gen-docs.ts) load this
	// module outside workerd, and only an empty database ever gets this far.
	team ??= defaultTeam((await import("cloudflare:workers")).env as TeamVars);
	await db
		.insert(teams)
		.values({ id: newId(), name: team.name, slug: team.slug, createdAt: Date.now() })
		.onConflictDoNothing({ target: teams.slug });
}

/** The oldest team: the implicit team every caller belongs to. */
export const OLDEST_TEAM_ID = sql`(select id from teams order by created_at, id limit 1)`;

/** Teams already loaded for a request, by its db instance (apps/worker/auth.ts loads it with the caller). */
const requestTeams = new WeakMap<Db, TeamRow>();

/** Remembers the team for this request's db instance, so currentTeam costs no query. */
export function primeTeam(db: Db, team: TeamRow | null | undefined): void {
	if (team) requestTeams.set(db, team);
}

/**
 * The caller's team. The team is implicit (every caller belongs to the one
 * team), so this is the oldest team, created on first use. Free when
 * authentication already loaded it for this request (primeTeam); otherwise
 * one query once the team exists.
 */
export async function currentTeam(db: Db): Promise<TeamRow> {
	const primed = requestTeams.get(db);
	if (primed) return primed;
	const first = () => db.select().from(teams).orderBy(asc(teams.createdAt), asc(teams.id)).get();
	const existing = await first();
	if (existing) {
		primeTeam(db, existing);
		return existing;
	}
	await ensureDefaultTeam(db);
	const created = await first();
	if (!created) throw new Error("no team after ensureDefaultTeam");
	primeTeam(db, created);
	return created;
}

/** After a rename: the request's remembered team is out of date. */
export function forgetTeam(db: Db): void {
	requestTeams.delete(db);
}
