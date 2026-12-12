// D1 tables for selects (named ranges on a video), stringouts (ordered lists
// of selects) and collections (saved groups of videos). Migration:
// migrations/0005_selects.sql. Routes: apps/worker/api/selects.ts, stringouts.ts
// and collections.ts. The DB says project for a folder, like the rest of the
// schema.
import { index, integer, primaryKey, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

/** A named range of one video (a subclip), with a note, tags and a label colour. */
export const selects = sqliteTable(
	"selects",
	{
		id: text("id").primaryKey(),
		videoId: text("video_id").notNull(),
		startSeconds: real("start_seconds").notNull(),
		endSeconds: real("end_seconds").notNull(),
		name: text("name").notNull(),
		note: text("note"),
		/** JSON array of strings, deduplicated ignoring case. */
		tags: text("tags", { mode: "json" }).$type<string[]>().notNull(),
		color: text("color"),
		createdById: text("created_by_id").notNull(),
		/** The API key it was made with, if any (agents); null for people in the app. */
		createdByKeyId: text("created_by_key_id"),
		createdAt: integer("created_at").notNull(),
		updatedAt: integer("updated_at").notNull(),
	},
	(t) => [
		index("selects_video_idx").on(t.videoId, t.startSeconds),
		index("selects_created_idx").on(t.createdAt),
		index("selects_creator_idx").on(t.createdById),
	],
);

/** An ordered list of selects from any videos; optionally filed in a folder (null = team level). */
export const stringouts = sqliteTable(
	"stringouts",
	{
		id: text("id").primaryKey(),
		teamId: text("team_id").notNull(),
		projectId: text("project_id"),
		name: text("name").notNull(),
		description: text("description"),
		createdById: text("created_by_id").notNull(),
		createdByKeyId: text("created_by_key_id"),
		createdAt: integer("created_at").notNull(),
		updatedAt: integer("updated_at").notNull(),
	},
	(t) => [
		index("stringouts_team_idx").on(t.teamId, t.projectId),
		index("stringouts_created_idx").on(t.createdAt),
	],
);

/** One entry of a stringout. The same select may appear more than once. */
export const stringoutItems = sqliteTable(
	"stringout_items",
	{
		stringoutId: text("stringout_id").notNull(),
		/** 0-based order within the stringout. */
		position: integer("position").notNull(),
		selectId: text("select_id").notNull(),
		note: text("note"),
	},
	(t) => [
		primaryKey({ columns: [t.stringoutId, t.position] }),
		index("stringout_items_select_idx").on(t.selectId),
	],
);

/** A saved group of videos: manual (a list of ids) or smart (a stored GET /videos query). */
export const collections = sqliteTable(
	"collections",
	{
		id: text("id").primaryKey(),
		teamId: text("team_id").notNull(),
		projectId: text("project_id"),
		kind: text("kind", { enum: ["manual", "smart"] }).notNull(),
		name: text("name").notNull(),
		description: text("description"),
		/** Smart collections: the GET /videos query parameters. null for manual ones. */
		filter: text("filter", { mode: "json" }).$type<Record<string, string | number | boolean> | null>(),
		createdById: text("created_by_id").notNull(),
		createdByKeyId: text("created_by_key_id"),
		createdAt: integer("created_at").notNull(),
		updatedAt: integer("updated_at").notNull(),
	},
	(t) => [
		index("collections_team_idx").on(t.teamId, t.projectId),
		index("collections_created_idx").on(t.createdAt),
	],
);

/** Members of a manual collection, in the order they were added. */
export const collectionVideos = sqliteTable(
	"collection_videos",
	{
		collectionId: text("collection_id").notNull(),
		videoId: text("video_id").notNull(),
		position: integer("position").notNull(),
		addedAt: integer("added_at").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.collectionId, t.videoId] }),
		index("collection_videos_order_idx").on(t.collectionId, t.position),
		index("collection_videos_video_idx").on(t.videoId),
	],
);
