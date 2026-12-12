// The kinema-index queue consumer (batch size 1). apps/worker/index.ts sends it
// the messages whose `kind` is "media-index". Outcomes:
// - done / skipped: ack;
// - wait (Mux still generating shots or captions): ack and send one delayed
//   re-check, unless one is already scheduled for the video;
// - busy (another consumer holds the run): ack and try again in 30 s, a few times;
// - error: retry with backoff; after MAX_ATTEMPTS the run is marked failed and
//   the message acked (kinema-index-dlq keeps only messages whose consumer
//   crashed outright; POST /videos/:id/index starts over).
import { getDb } from "../../db/client.ts";
import { depsFromEnv, type MediaIndexDeps } from "./deps.ts";
import { type JobOutcome, markFailed, RetryLaterError, reserveWake, runIndexJob } from "./pipeline.ts";
import type { IndexJob } from "./runs.ts";

/** Must match max_retries on the kinema-index consumer in wrangler.jsonc. */
export const MAX_ATTEMPTS = 10;
const BUSY_DELAY_SECONDS = 30;
const MAX_BUSY = 10;

/** Handles one job and returns what happened (exported for tests). */
export async function handleIndexJob(
	env: Env,
	job: IndexJob,
	deps: MediaIndexDeps = depsFromEnv(env),
): Promise<JobOutcome> {
	const db = getDb(env);
	const outcome = await runIndexJob(env, db, deps, job);
	if (outcome.kind === "wait") {
		const at = Date.now() + outcome.delaySeconds * 1000;
		if (await reserveWake(db, job.videoId, job, at)) {
			const next: IndexJob = { ...job, reason: "wake", waits: (job.waits ?? 0) + 1 };
			delete next.force;
			await env.INDEX_QUEUE.send(next, { delaySeconds: outcome.delaySeconds });
		}
	} else if (outcome.kind === "busy" && (job.busy ?? 0) < MAX_BUSY) {
		await env.INDEX_QUEUE.send({ ...job, busy: (job.busy ?? 0) + 1 }, { delaySeconds: BUSY_DELAY_SECONDS });
	}
	return outcome;
}

export async function handleMediaIndexBatch(messages: readonly Message<unknown>[], env: Env): Promise<void> {
	for (const message of messages) {
		const job = message.body as IndexJob;
		try {
			await handleIndexJob(env, job);
			message.ack();
		} catch (error) {
			console.error("media index job failed", job.videoId, job.reason, message.attempts, error);
			if (message.attempts >= MAX_ATTEMPTS) {
				await markFailed(getDb(env), job.videoId, error).catch(() => {});
				message.ack();
				continue;
			}
			// Rate limits back off longer than other failures.
			const base = error instanceof RetryLaterError ? 120 : 30;
			message.retry({ delaySeconds: Math.min(900, base * 2 ** (message.attempts - 1)) });
		}
	}
}
