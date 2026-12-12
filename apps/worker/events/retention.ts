// Hourly pruning of the event log, webhook delivery history and audit log (apps/worker/cron.ts).
import { inArray, lt } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { auditLog, events, webhookDeliveries } from "../db/schema.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
export const EVENT_RETENTION_MS = 90 * DAY_MS;
export const DELIVERY_RETENTION_MS = 30 * DAY_MS;
export const AUDIT_RETENTION_MS = 365 * DAY_MS;
/** Rows per DELETE and DELETEs per run, so one run stays short; the next hour continues. */
const PRUNE_BATCH = 1000;
const PRUNE_MAX_BATCHES = 20;

export async function pruneEventLog(
	db: Db,
	now = Date.now(),
): Promise<{ events: number; deliveries: number }> {
	let prunedEvents = 0;
	for (let i = 0; i < PRUNE_MAX_BATCHES; i++) {
		const ids = db
			.select({ id: events.id })
			.from(events)
			.where(lt(events.createdAt, now - EVENT_RETENTION_MS))
			.limit(PRUNE_BATCH);
		const { meta } = await db.delete(events).where(inArray(events.id, ids)).run();
		prunedEvents += meta.changes;
		if (meta.changes < PRUNE_BATCH) break;
	}
	let prunedDeliveries = 0;
	for (let i = 0; i < PRUNE_MAX_BATCHES; i++) {
		const ids = db
			.select({ id: webhookDeliveries.id })
			.from(webhookDeliveries)
			.where(lt(webhookDeliveries.createdAt, now - DELIVERY_RETENTION_MS))
			.limit(PRUNE_BATCH);
		const { meta } = await db.delete(webhookDeliveries).where(inArray(webhookDeliveries.id, ids)).run();
		prunedDeliveries += meta.changes;
		if (meta.changes < PRUNE_BATCH) break;
	}
	return { events: prunedEvents, deliveries: prunedDeliveries };
}

/** Audit entries older than a year, in batches like pruneEventLog. Returns how many went. */
export async function pruneAuditLog(db: Db, now = Date.now()): Promise<number> {
	let pruned = 0;
	for (let i = 0; i < PRUNE_MAX_BATCHES; i++) {
		const ids = db
			.select({ id: auditLog.id })
			.from(auditLog)
			.where(lt(auditLog.createdAt, now - AUDIT_RETENTION_MS))
			.limit(PRUNE_BATCH);
		const { meta } = await db.delete(auditLog).where(inArray(auditLog.id, ids)).run();
		pruned += meta.changes;
		if (meta.changes < PRUNE_BATCH) break;
	}
	return pruned;
}
