import { drizzle } from "drizzle-orm/d1";
import * as schema from "./schema.ts";

export function getDb(env: Env) {
	const db = drizzle(env.DB, { schema });
	databaseTeamVars.set(db, {
		DEFAULT_TEAM_NAME: env.DEFAULT_TEAM_NAME,
		DEFAULT_TEAM_SLUG: env.DEFAULT_TEAM_SLUG,
	});
	return db;
}

export type Db = ReturnType<typeof getDb>;
const databaseTeamVars = new WeakMap<Db, Partial<Pick<Env, "DEFAULT_TEAM_NAME" | "DEFAULT_TEAM_SLUG">>>();

/** Request-local configuration without a dependency on the Worker runtime. */
export function teamVarsForDb(db: Db) {
	return databaseTeamVars.get(db) ?? {};
}
export type UserRow = typeof schema.users.$inferSelect;
export type TeamRow = typeof schema.teams.$inferSelect;
export type ProjectRow = typeof schema.projects.$inferSelect;
export type VideoRow = typeof schema.videos.$inferSelect;
export type VideoFileRow = typeof schema.videoFiles.$inferSelect;
export type CommentRow = typeof schema.comments.$inferSelect;
