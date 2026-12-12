import { drizzle } from "drizzle-orm/d1";
import * as schema from "./schema.ts";

export function getDb(env: Env) {
	return drizzle(env.DB, { schema });
}

export type Db = ReturnType<typeof getDb>;
export type UserRow = typeof schema.users.$inferSelect;
export type TeamRow = typeof schema.teams.$inferSelect;
export type ProjectRow = typeof schema.projects.$inferSelect;
export type VideoRow = typeof schema.videos.$inferSelect;
export type VideoFileRow = typeof schema.videoFiles.$inferSelect;
export type CommentRow = typeof schema.comments.$inferSelect;
