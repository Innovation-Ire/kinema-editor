import { handleImportBatch, IMPORT_MESSAGE_KIND } from "./api/imports.ts";
import { app } from "./app.ts";
import { runScheduled } from "./cron.ts";
import { getDb } from "./db/client.ts";
import { handleWebhookQueue } from "./events/queue.ts";
import { handleMediaIndexBatch } from "./media/index/queue.ts";
import { isIndexJob } from "./media/index/runs.ts";
import { sweepMediaIndex } from "./media/index/sweep.ts";
import { handleQcBatch, isQcMessage } from "./qc/jobs.ts";
import { handleStorageBatch, isStorageMessage } from "./storage/jobs.ts";

// Workers requires Durable Object classes to be exported from the entry module.
export { QcContainer } from "./qc/container.ts";
export { TeamRoom } from "./rooms/team-room.ts";
export { VideoRoom } from "./rooms/video-room.ts";

/** One queue carries webhook deliveries, URL imports and QC runs; `kind` tells them apart (webhook messages have none). */
function isImport(message: Message<unknown>): boolean {
	const body = message.body as { kind?: unknown } | null;
	return body?.kind === IMPORT_MESSAGE_KIND;
}

export default {
	fetch: app.fetch,
	async scheduled(controller, env, ctx) {
		ctx.waitUntil(runScheduled(controller, env));
		// Media index backup triggers and garbage collection (apps/worker/media/index/sweep.ts).
		if (controller.cron === "*/5 * * * *") {
			ctx.waitUntil(
				sweepMediaIndex(env, getDb(env)).catch((error) => console.error("media index sweep failed", error)),
			);
		}
	},
	async queue(batch, env) {
		const imports = batch.messages.filter(isImport);
		const qc = batch.messages.filter(isQcMessage);
		const indexing = batch.messages.filter((m) => isIndexJob(m.body));
		const storage = batch.messages.filter(isStorageMessage);
		const deliveries = batch.messages.filter(
			(m) => !isImport(m) && !isQcMessage(m) && !isIndexJob(m.body) && !isStorageMessage(m),
		);
		await Promise.all([
			imports.length > 0 ? handleImportBatch(imports, env) : null,
			qc.length > 0 ? handleQcBatch(qc, env) : null,
			indexing.length > 0 ? handleMediaIndexBatch(indexing, env) : null,
			storage.length > 0 ? handleStorageBatch(storage, env) : null,
			deliveries.length > 0 ? handleWebhookQueue({ ...batch, messages: deliveries }, env) : null,
		]);
	},
} satisfies ExportedHandler<Env>;
