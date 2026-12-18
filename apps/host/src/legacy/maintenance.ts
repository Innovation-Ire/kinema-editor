import { transaction, type Pool } from "../db/pool.ts";
import type { PostgresObjectStore } from "./objects.ts";
/** Call from the host's maintenance lifecycle; no child-owned timers or filesystem roots. */
export async function maintainLegacyStores(pool: Pool, objects?: PostgresObjectStore) {
	const result = await transaction(pool, async (db) => {
		await db.query("SELECT pg_advisory_xact_lock(1381191254)");
		const expired = (
			await db.query("DELETE FROM host_legacy_trash WHERE expires_at<=$1 RETURNING snapshot", [Date.now()])
		).rows;
		const keys = new Set<string>();
		for (const row of expired) {
			const snapshot = row.snapshot as Record<string, { key?: string | null }[]>;
			for (const table of ["video_files", "comment_attachments"])
				for (const file of snapshot[table] ?? []) if (file.key) keys.add(file.key);
		}
		const pending = (
			await db.query(
				"DELETE FROM comment_attachments WHERE comment_id IS NULL AND created_at<$1 RETURNING key",
				[Date.now() - 86400000],
			)
		).rows;
		for (const row of pending) keys.add(String(row.key));
		for (const key of keys) {
			const referenced = (
				await db.query(
					`SELECT 1 FROM video_files WHERE key=$1 UNION ALL SELECT 1 FROM comment_attachments WHERE key=$1 UNION ALL SELECT 1 FROM host_legacy_trash WHERE EXISTS(SELECT 1 FROM jsonb_array_elements(snapshot->'video_files') f WHERE f->>'key'=$1) OR EXISTS(SELECT 1 FROM jsonb_array_elements(snapshot->'comment_attachments') a WHERE a->>'key'=$1) LIMIT 1`,
					[key],
				)
			).rows.length;
			if (!referenced) {
				await db.query("DELETE FROM host_legacy_objects WHERE key=$1", [key]);
				await db.query("UPDATE host_legacy_uploads SET state='aborted' WHERE key=$1", [key]);
			}
		}
		return { expiredTrash: expired.length, expiredAttachments: pending.length };
	});
	return { ...result, removedBlobs: objects ? await objects.collectGarbage() : 0 };
}
