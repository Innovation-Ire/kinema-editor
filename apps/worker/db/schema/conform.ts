// Conform tables (migrations/0011_conform.sql): review renditions requested as
// offline-edit proxies. A raw clip uploaded without a proxy file can still be
// edited offline from a static MP4 rendition of its Mux review asset; this
// row tracks that request per video (POST /conform/proxies) so conform maps
// don't ask Mux about every clip.

import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const proxyRenditions = sqliteTable(
	"proxy_renditions",
	{
		videoId: text("video_id").primaryKey(),
		/** The asset the rendition belongs to; a reprocess swaps the asset and makes the row stale. */
		muxAssetId: text("mux_asset_id").notNull(),
		/** The resolution asked for: 720p, 540p, 1080p or highest. */
		resolution: text("resolution").notNull(),
		status: text("status", { enum: ["preparing", "ready", "unavailable"] }).notNull(),
		/** Mux's file name, e.g. 720p.mp4: https://stream.mux.com/{playbackId}/{name}. */
		renditionName: text("rendition_name"),
		sizeBytes: integer("size_bytes"),
		width: integer("width"),
		height: integer("height"),
		error: text("error"),
		requestedByUserId: text("requested_by_user_id"),
		requestedByKeyId: text("requested_by_key_id"),
		requestedAt: integer("requested_at").notNull(),
		lastPolledAt: integer("last_polled_at"),
		updatedAt: integer("updated_at").notNull(),
	},
	(t) => [index("proxy_renditions_status_idx").on(t.status, t.lastPolledAt)],
);
