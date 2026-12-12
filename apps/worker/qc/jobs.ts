// Queuing QC runs and starting them. A run is a qc_runs row plus a message on
// WEBHOOK_QUEUE (`kind: "qc"`, routed here by apps/worker/index.ts). The consumer
// presigns the file, mints the run's callback token and hands the run to a
// runner (apps/worker/qc/runner.ts), which answers at once; the result arrives
// later at /webhooks/qc/:runId (apps/worker/qc/callback.ts). A runner that can't
// start is retried with backoff, then the run fails.
import { and, eq, inArray, ne } from "drizzle-orm";
import { z } from "zod";
import type { FileRole } from "#shared/contract.ts";
import type { QcTrigger } from "#shared/operations/qc.ts";
import { isPhoto } from "#shared/photos.ts";
import { detectParams, QC_CHECK_IDS, type QcCheckId, type QcRunnerRequest } from "#shared/qc.ts";
import { toHex } from "../api/key-secret.ts";
import { folderTeamId } from "../api/video-store.ts";
import { type Db, getDb } from "../db/client.ts";
import { qcRuns } from "../db/schema/qc.ts";
import { videoFiles, videos } from "../db/schema.ts";
import type { EventActor } from "../events/emit.ts";
import { newId } from "../http.ts";
import { presignGet } from "../storage/r2.ts";
import { QC_INPUT_URL_TTL_SECONDS, QC_MAX_START_ATTEMPTS, QC_MESSAGE_KIND, qcCallbackUrl } from "./config.ts";
import { type QcRunner, resolveQcRunner } from "./runner.ts";
import { failRun, loadProfile, type QcRunRow } from "./store.ts";

const qcMessageSchema = z.object({ kind: z.literal(QC_MESSAGE_KIND), runId: z.string().min(1) });
export type QcMessage = z.infer<typeof qcMessageSchema>;

export function isQcMessage(message: Message<unknown>): boolean {
	const body = message.body as { kind?: unknown } | null;
	return body?.kind === QC_MESSAGE_KIND;
}

/** The file row (not apps/worker/api/files.ts getFile: that module imports this one). */
async function getFile(db: Db, videoId: string, role: FileRole) {
	return await db
		.select({ status: videoFiles.status, key: videoFiles.key, contentType: videoFiles.contentType })
		.from(videoFiles)
		.where(and(eq(videoFiles.videoId, videoId), eq(videoFiles.role, role)))
		.get();
}

function readyKey(file: { status: string; key: string | null } | undefined): string | null {
	return file?.status === "ready" && file.key ? file.key : null;
}

export type EnqueueResult = { run: QcRunRow } | { notReady: FileRole | null };

/**
 * Queues a run for a video: on the requested role, else the source when it's
 * uploaded, else the proxy. Any run still queued or running for the video is
 * superseded. Returns `notReady` when there is no file to check.
 */
export async function enqueueQc(
	env: Env,
	db: Db,
	input: { videoId: string; trigger: QcTrigger; role?: FileRole; actor: EventActor; now?: number },
): Promise<EnqueueResult> {
	const now = input.now ?? Date.now();
	const [source, proxy] = await Promise.all([
		getFile(db, input.videoId, "source"),
		getFile(db, input.videoId, "proxy"),
	]);
	if (isPhoto(source?.contentType)) return { notReady: "source" };
	const keys: Record<FileRole, string | null> = { source: readyKey(source), proxy: readyKey(proxy) };
	const role: FileRole | null = input.role ?? (keys.source ? "source" : keys.proxy ? "proxy" : null);
	const fileKey = role ? keys[role] : null;
	if (!role || !fileKey) return { notReady: role };

	const id = newId();
	const run = await db
		.insert(qcRuns)
		.values({
			id,
			videoId: input.videoId,
			role,
			fileKey,
			trigger: input.trigger,
			status: "queued",
			requestedByUserId: input.actor?.userId ?? null,
			requestedByKeyId: input.actor?.keyId ?? null,
			createdAt: now,
		})
		.returning()
		.get();
	await db
		.update(qcRuns)
		.set({ status: "superseded", token: null, completedAt: now })
		.where(
			and(
				eq(qcRuns.videoId, input.videoId),
				ne(qcRuns.id, id),
				inArray(qcRuns.status, ["queued", "running"]),
			),
		)
		.run();
	try {
		await env.WEBHOOK_QUEUE.send({ kind: QC_MESSAGE_KIND, runId: id } satisfies QcMessage);
	} catch (error) {
		console.error("qc: queueing a run failed", id, error);
		await failRun(env, db, id, "Couldn't queue the run. Try again.", now);
		return { run: (await db.select().from(qcRuns).where(eq(qcRuns.id, id)).get()) ?? run };
	}
	return { run };
}

/**
 * After an upload or import completes. QC checks the source when there is
 * one, so a proxy finishing after the source doesn't start a second run of
 * the same source file. Never throws.
 */
export async function enqueueQcAfterUpload(
	env: Env,
	db: Db,
	videoId: string,
	uploadedRole: FileRole,
	trigger: Extract<QcTrigger, "upload" | "import">,
	actor: EventActor,
): Promise<void> {
	if (!resolveQcRunner(env)) return;
	try {
		if (uploadedRole === "proxy") {
			const source = readyKey(await getFile(db, videoId, "source"));
			if (source) {
				const existing = await db
					.select({ id: qcRuns.id })
					.from(qcRuns)
					.where(
						and(
							eq(qcRuns.videoId, videoId),
							eq(qcRuns.role, "source"),
							eq(qcRuns.fileKey, source),
							inArray(qcRuns.status, ["queued", "running", "completed"]),
						),
					)
					.get();
				if (existing) return;
			}
		}
		await enqueueQc(env, db, { videoId, trigger, actor });
	} catch (error) {
		console.error("qc: queueing after upload failed", videoId, error);
	}
}

// ---------------------------------------------------------------------------
// The queue consumer

export type QcDeps = {
	/** Who runs it; default resolveQcRunner(env) (QC_RUNNER_URL, else the container). */
	runner: QcRunner | null;
	presign: (env: Env, key: string, ttlSeconds: number) => Promise<string>;
	now: () => number;
	/** The callback token. */
	token: () => string;
};

const DEFAULT_DEPS: Omit<QcDeps, "runner"> = {
	presign: (env, key, ttl) => presignGet(env, key, { expiresInSeconds: ttl }),
	now: () => Date.now(),
	token: () => toHex(crypto.getRandomValues(new Uint8Array(32))),
};

/** Retry delay: 30 s, 1, 2, 4 … minutes, at most 10. */
function backoffSeconds(attempts: number): number {
	return Math.min(30 * 2 ** Math.max(0, attempts - 1), 600);
}

async function startOne(message: Message<unknown>, env: Env, db: Db, deps: QcDeps): Promise<void> {
	const parsed = qcMessageSchema.safeParse(message.body);
	if (!parsed.success) {
		console.warn("qc message dropped: malformed", message.id);
		message.ack();
		return;
	}
	const run = await db.select().from(qcRuns).where(eq(qcRuns.id, parsed.data.runId)).get();
	if (!run || run.status !== "queued") {
		message.ack(); // superseded, expired or already started
		return;
	}
	const file = await getFile(db, run.videoId, run.role);
	if (readyKey(file) !== run.fileKey) {
		await failRun(env, db, run.id, "The file changed before the checks started.", deps.now());
		message.ack();
		return;
	}
	if (!deps.runner) {
		await failRun(env, db, run.id, "Quality checks aren't set up on this server.", deps.now());
		message.ack();
		return;
	}
	const video = await db
		.select({ projectId: videos.projectId })
		.from(videos)
		.where(eq(videos.id, run.videoId))
		.get();
	const { profile } = await loadProfile(db, video ? await folderTeamId(db, video.projectId) : null);
	const token = deps.token();
	const attempts = run.attempts + 1;
	const started = await db
		.update(qcRuns)
		.set({ status: "running", token, attempts, startedAt: deps.now() })
		.where(and(eq(qcRuns.id, run.id), eq(qcRuns.status, "queued")))
		.returning({ id: qcRuns.id })
		.get();
	if (!started) {
		message.ack();
		return;
	}
	const checks: QcCheckId[] = QC_CHECK_IDS.filter((id) => id !== "flash" || profile.flash.enabled);
	try {
		const request: QcRunnerRequest = {
			runId: run.id,
			url: await deps.presign(env, run.fileKey, QC_INPUT_URL_TTL_SECONDS),
			callbackUrl: qcCallbackUrl(env, run.id),
			token,
			checks,
			params: detectParams(profile),
		};
		await deps.runner.start(request);
		message.ack();
	} catch (error) {
		console.warn("qc: the runner didn't take the run", run.id, deps.runner.name, attempts, error);
		if (attempts < QC_MAX_START_ATTEMPTS) {
			await db
				.update(qcRuns)
				.set({ status: "queued", token: null })
				.where(and(eq(qcRuns.id, run.id), eq(qcRuns.status, "running"), eq(qcRuns.token, token)))
				.run();
			message.retry({ delaySeconds: backoffSeconds(attempts) });
			return;
		}
		const reason = error instanceof Error ? error.message : "unknown error";
		await failRun(env, db, run.id, `The checks couldn't start: ${reason}`, deps.now());
		message.ack();
	}
}

/** Queue consumer for QC messages. Starts runs in parallel (each waits seconds for a container). Never throws. */
export async function handleQcBatch(
	messages: readonly Message<unknown>[],
	env: Env,
	overrides: Partial<QcDeps> = {},
): Promise<void> {
	const deps: QcDeps = {
		...DEFAULT_DEPS,
		runner: "runner" in overrides ? (overrides.runner ?? null) : resolveQcRunner(env),
		...overrides,
	};
	const db = getDb(env);
	await Promise.all(
		messages.map(async (message) => {
			try {
				await startOne(message, env, db, deps);
			} catch (error) {
				console.error("qc message failed", message.id, error);
				message.retry({ delaySeconds: backoffSeconds(message.attempts) });
			}
		}),
	);
}
