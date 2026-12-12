// Storage jobs (storage_jobs rows) run on WEBHOOK_QUEUE as `kind: "storage"`
// messages (apps/worker/index.ts routes them here): moving a file between storage
// classes and re-hashing it. Each message runs one job until it finishes or
// the batch's time budget runs out; the job's checkpoint (`state`) is saved as
// it goes and an unfinished job re-queues itself, so a 90 GB file spans as
// many messages as it needs. The hourly cron re-queues jobs whose message was
// lost (requeueStaleStorageJobs).
import { and, eq, inArray, lt } from "drizzle-orm";
import { z } from "zod";
import type { EventType } from "#shared/api.ts";
import type { FileRole, StorageClass } from "#shared/contract.ts";
import type { StorageJob } from "#shared/schemas/storage.ts";
import { SINGLE_COPY_MAX_BYTES } from "#shared/storage-rates.ts";
import { toVideoFile } from "../api/mappers.ts";
import { folderTeamId } from "../api/video-store.ts";
import { type Db, getDb } from "../db/client.ts";
import { storageJobs } from "../db/schema/storage.ts";
import { videoFiles, videos } from "../db/schema.ts";
import { type EventActor, emitEventFromEnv } from "../events/emit.ts";
import { signalVideoChanged } from "../media/process.ts";
import {
	digestStream,
	hashNextSegment,
	SEGMENT_BYTES,
	type SegmentedHashState,
	SINGLE_PASS_MAX_BYTES,
} from "./checksum.ts";
import { R2Error } from "./r2.ts";
import {
	abortClassCopy,
	type ClassCopyState,
	completeClassCopy,
	copyObjectToClass,
	copyPartSize,
	copyPartsUntil,
	readObjectHeaders,
	type S3Fetch,
	s3Fetch,
	startClassCopy,
	syncStorageClasses,
} from "./tiering.ts";

export const STORAGE_MESSAGE_KIND = "storage";
const messageSchema = z.object({ kind: z.literal(STORAGE_MESSAGE_KIND), jobId: z.string().min(1) });
export type StorageMessage = z.infer<typeof messageSchema>;

export type StorageJobRow = typeof storageJobs.$inferSelect;

/** Seams for tests. */
export type StorageJobDeps = {
	fetchS3: S3Fetch | null;
	now: () => number;
	/** Wall time for one batch (a queue consumer gets 15 minutes). */
	budgetMs: number;
	/** Multipart copy part size; null picks copyPartSize(size). */
	partSize: number | null;
	singleCopyMaxBytes: number;
	singlePassMaxBytes: number;
	segmentBytes: number;
	/** Segments hashed per message (bounds CPU per invocation). */
	segmentsPerRun: number;
	/** Retryable failures before a job fails for good. */
	maxAttempts: number;
};

const DEFAULT_DEPS: StorageJobDeps = {
	fetchS3: null,
	now: () => Date.now(),
	budgetMs: 12 * 60_000,
	partSize: null,
	singleCopyMaxBytes: SINGLE_COPY_MAX_BYTES,
	singlePassMaxBytes: SINGLE_PASS_MAX_BYTES,
	segmentBytes: SEGMENT_BYTES,
	segmentsPerRun: 1,
	maxAttempts: 5,
};

export function toStorageJob(row: StorageJobRow): StorageJob {
	const result = row.result as { sha256?: unknown; expected?: unknown; match?: unknown } | null;
	return {
		id: row.id,
		kind: row.kind,
		videoId: row.videoId,
		role: row.role,
		status: row.status,
		targetClass: row.targetClass,
		bytesTotal: row.bytesTotal,
		bytesDone: row.bytesDone,
		progress: row.bytesTotal ? Math.min(1, row.bytesDone / row.bytesTotal) : null,
		result:
			row.kind === "verify" && result && typeof result.sha256 === "string"
				? {
						sha256: result.sha256,
						expected: typeof result.expected === "string" ? result.expected : null,
						match: typeof result.match === "boolean" ? result.match : null,
					}
				: null,
		error: row.error,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
		finishedAt: row.finishedAt,
	};
}

export async function enqueueStorageJob(env: Env, jobId: string, delaySeconds = 0): Promise<void> {
	const body: StorageMessage = { kind: STORAGE_MESSAGE_KIND, jobId };
	await env.WEBHOOK_QUEUE.send(body, delaySeconds > 0 ? { delaySeconds } : undefined);
}

export function isStorageMessage(message: Message<unknown>): boolean {
	const body = message.body as { kind?: unknown } | null;
	return body?.kind === STORAGE_MESSAGE_KIND;
}

/** A file event (file.storage_class.changed, file.checksum.mismatch) with the file after the change. */
export async function emitFileEvent(
	env: Env,
	db: Db,
	videoId: string,
	role: FileRole,
	type: EventType,
	extra: Record<string, unknown>,
	actor: EventActor,
): Promise<void> {
	const video = await db.select().from(videos).where(eq(videos.id, videoId)).get();
	if (!video) return;
	const teamId = await folderTeamId(db, video.projectId);
	if (!teamId) return;
	const file = await db
		.select()
		.from(videoFiles)
		.where(and(eq(videoFiles.videoId, videoId), eq(videoFiles.role, role)))
		.get();
	await emitEventFromEnv(env, db, {
		type,
		teamId,
		folderId: video.projectId,
		videoId,
		data: { videoId, role, file: toVideoFile(file, role), ...extra },
		actor,
	});
	await signalVideoChanged(env, db, video).catch((error: unknown) => console.warn("signal failed", error));
}

function actorOf(job: StorageJobRow): EventActor {
	return job.requestedByUserId ? { userId: job.requestedByUserId, keyId: job.requestedByKeyId } : null;
}

/** A failure worth retrying: R2 5xx/429 or a network error. */
export function isRetryable(error: unknown): boolean {
	if (error instanceof R2Error) return error.status >= 500 || error.status === 429;
	return error instanceof TypeError; // fetch network failures
}

type Outcome = "done" | "continue";

async function update(db: Db, job: StorageJobRow, set: Partial<StorageJobRow>, now: number): Promise<void> {
	await db
		.update(storageJobs)
		.set({ ...set, updatedAt: now })
		.where(eq(storageJobs.id, job.id))
		.run();
}

async function fail(
	env: Env,
	db: Db,
	job: StorageJobRow,
	message: string,
	deps: StorageJobDeps,
): Promise<void> {
	const now = deps.now();
	const state = job.state as Partial<ClassCopyState> | null;
	if (job.kind === "storage_class" && state?.uploadId) {
		try {
			await abortClassCopy(env, deps.fetchS3 ?? s3Fetch(env), job.key, state.uploadId);
		} catch (error) {
			// The bucket's multipart-abort lifecycle rule reaps it after 7 days.
			console.warn("storage job: abort failed", job.id, error);
		}
	}
	await update(
		db,
		job,
		{ status: "failed", error: message, finishedAt: now, state: null, attempts: job.attempts },
		now,
	);
}

/** Runs one job until it finishes or `deadline`. Throws retryable errors. */
export async function runStorageJob(
	env: Env,
	db: Db,
	jobId: string,
	deadline: number,
	overrides: Partial<StorageJobDeps> = {},
): Promise<Outcome> {
	const deps = { ...DEFAULT_DEPS, ...overrides };
	const job = await db.select().from(storageJobs).where(eq(storageJobs.id, jobId)).get();
	if (!job || job.status === "succeeded" || job.status === "failed") return "done";
	await update(db, job, { status: "running" }, deps.now());

	const file = await db
		.select()
		.from(videoFiles)
		.where(and(eq(videoFiles.videoId, job.videoId), eq(videoFiles.role, job.role)))
		.get();
	if (!file || file.status !== "ready" || file.key !== job.key) {
		await fail(env, db, job, "The file was replaced or deleted before the job finished.", deps);
		return "done";
	}
	const size = job.bytesTotal ?? file.sizeBytes ?? 0;
	return job.kind === "storage_class"
		? await runClassJob(env, db, job, file.storageClass, size, deadline, deps)
		: await runVerifyJob(env, db, job, file.sha256, size, deadline, deps);
}

async function runClassJob(
	env: Env,
	db: Db,
	job: StorageJobRow,
	currentClass: StorageClass,
	size: number,
	deadline: number,
	deps: StorageJobDeps,
): Promise<Outcome> {
	const target = job.targetClass;
	if (!target) {
		await fail(env, db, job, "The job has no target class.", deps);
		return "done";
	}
	const fetchS3 = deps.fetchS3 ?? s3Fetch(env);
	const state = job.state as ClassCopyState | null;
	if (currentClass === target && !state) {
		await finishClassJob(env, db, job, currentClass, size, deps);
		return "done";
	}
	if (size <= deps.singleCopyMaxBytes) {
		await copyObjectToClass(env, fetchS3, job.key, target);
	} else {
		let copy = state;
		if (!copy?.uploadId) {
			const head = await readObjectHeaders(env, job.key);
			if (!head) {
				await fail(env, db, job, "The object is missing from storage.", deps);
				return "done";
			}
			const uploadId = await startClassCopy(env, fetchS3, job.key, target, head.headers);
			copy = { uploadId, partSize: deps.partSize ?? copyPartSize(size), parts: {} };
			await update(db, job, { state: copy }, deps.now());
		}
		const result = await copyPartsUntil(
			env,
			fetchS3,
			job.key,
			size,
			copy,
			deadline,
			deps.now,
			(next, bytesDone) => update(db, job, { state: next, bytesDone }, deps.now()),
		);
		if (!result.done) return "continue";
		await completeClassCopy(
			env,
			fetchS3,
			job.key,
			copy.uploadId,
			Object.entries(result.state.parts).map(([n, etag]) => ({ partNumber: Number(n), etag })),
		);
	}
	await finishClassJob(env, db, job, currentClass, size, deps);
	return "done";
}

async function finishClassJob(
	env: Env,
	db: Db,
	job: StorageJobRow,
	previous: StorageClass,
	size: number,
	deps: StorageJobDeps,
): Promise<void> {
	const now = deps.now();
	const target = job.targetClass ?? previous;
	await db
		.update(videoFiles)
		.set({ storageClass: target, storageClassCheckedAt: now })
		.where(
			and(eq(videoFiles.videoId, job.videoId), eq(videoFiles.role, job.role), eq(videoFiles.key, job.key)),
		)
		.run();
	await update(
		db,
		job,
		{ status: "succeeded", bytesDone: size, state: null, error: null, finishedAt: now },
		now,
	);
	if (previous !== target) {
		await emitFileEvent(
			env,
			db,
			job.videoId,
			job.role,
			"file.storage_class.changed",
			{ previous: { storageClass: previous }, via: "api", jobId: job.id },
			actorOf(job),
		);
	}
}

async function runVerifyJob(
	env: Env,
	db: Db,
	job: StorageJobRow,
	expectedRaw: string | null,
	size: number,
	deadline: number,
	deps: StorageJobDeps,
): Promise<Outcome> {
	let sha256: string;
	if (size <= deps.singlePassMaxBytes) {
		const object = await env.BUCKET.get(job.key);
		if (!object) {
			await fail(env, db, job, "The object is missing from storage.", deps);
			return "done";
		}
		const result = await digestStream(object.body, (bytes) =>
			update(db, job, { bytesDone: bytes }, deps.now()),
		);
		if (result.bytes !== object.size) throw new R2Error(502, "short_read", "Storage ended the read early.");
		sha256 = result.sha256;
	} else {
		let state = (job.state as SegmentedHashState | null) ?? { offset: 0, sha: null };
		let digest: string | null = null;
		for (let i = 0; i < deps.segmentsPerRun && digest === null; i++) {
			if (i > 0 && deps.now() >= deadline) break;
			const step = await hashNextSegment(env.BUCKET, job.key, size, state, deps.segmentBytes);
			state = step.state;
			digest = step.sha256;
			await update(db, job, { state, bytesDone: state.offset }, deps.now());
		}
		if (digest === null) return "continue";
		sha256 = digest;
	}
	const now = deps.now();
	const expected = expectedRaw?.toLowerCase() ?? null;
	const match = expected === null ? null : expected === sha256;
	const verdict = match === null ? "recorded" : match ? "match" : "mismatch";
	await db
		.update(videoFiles)
		.set({
			sha256VerifiedAt: now,
			sha256VerifyResult: verdict,
			sha256Actual: sha256,
			...(expected === null ? { sha256 } : {}),
		})
		.where(
			and(eq(videoFiles.videoId, job.videoId), eq(videoFiles.role, job.role), eq(videoFiles.key, job.key)),
		)
		.run();
	await update(
		db,
		job,
		{
			status: "succeeded",
			bytesDone: size,
			state: null,
			error: null,
			finishedAt: now,
			result: { sha256, expected, match },
		},
		now,
	);
	if (match === false) {
		await emitFileEvent(
			env,
			db,
			job.videoId,
			job.role,
			"file.checksum.mismatch",
			{ expected, actual: sha256, jobId: job.id },
			actorOf(job),
		);
	} else {
		const video = await db.select().from(videos).where(eq(videos.id, job.videoId)).get();
		if (video) await signalVideoChanged(env, db, video).catch(() => undefined);
	}
	return "done";
}

/** Queue consumer for storage messages: jobs run one after another against one deadline. */
export async function handleStorageBatch(
	messages: readonly Message<unknown>[],
	env: Env,
	overrides: Partial<StorageJobDeps> = {},
): Promise<void> {
	const deps = { ...DEFAULT_DEPS, ...overrides };
	const db = getDb(env);
	const deadline = deps.now() + deps.budgetMs;
	for (const message of messages) {
		const parsed = messageSchema.safeParse(message.body);
		if (!parsed.success) {
			message.ack();
			continue;
		}
		const { jobId } = parsed.data;
		if (deps.now() >= deadline) {
			// Out of time before it started: start afresh in a new message.
			await enqueueStorageJob(env, jobId);
			message.ack();
			continue;
		}
		try {
			const outcome = await runStorageJob(env, db, jobId, deadline, overrides);
			if (outcome === "continue") await enqueueStorageJob(env, jobId);
			message.ack();
		} catch (error) {
			const job = await db.select().from(storageJobs).where(eq(storageJobs.id, jobId)).get();
			if (!job) {
				message.ack();
				continue;
			}
			const attempts = job.attempts + 1;
			const reason = error instanceof Error ? error.message : String(error);
			console.warn("storage job failed", jobId, attempts, error);
			if (isRetryable(error) && attempts < deps.maxAttempts) {
				await update(db, job, { attempts, error: reason, status: "queued" }, deps.now());
				message.retry({ delaySeconds: 30 * attempts });
			} else {
				await fail(env, db, { ...job, attempts }, reason, deps);
				message.ack();
			}
		}
	}
}

/** Jobs queued or running with no progress for 30 minutes lost their message: queue them again. */
export async function requeueStaleStorageJobs(env: Env, db: Db, now = Date.now()): Promise<number> {
	const stale = await db
		.select({ id: storageJobs.id })
		.from(storageJobs)
		.where(
			and(inArray(storageJobs.status, ["queued", "running"]), lt(storageJobs.updatedAt, now - 30 * 60_000)),
		)
		.limit(50)
		.all();
	for (const job of stale) {
		await db.update(storageJobs).set({ updatedAt: now }).where(eq(storageJobs.id, job.id)).run();
		await enqueueStorageJob(env, job.id);
	}
	return stale.length;
}

/**
 * Hourly: record storage classes changed by lifecycle rules (emitting
 * file.storage_class.changed with via "lifecycle") and re-queue stalled jobs.
 */
export async function runStorageHourly(env: Env, db: Db, now = Date.now()): Promise<void> {
	const changes = await syncStorageClasses(env, db, now);
	for (const change of changes) {
		await emitFileEvent(
			env,
			db,
			change.videoId,
			change.role,
			"file.storage_class.changed",
			{ previous: { storageClass: change.from }, via: "lifecycle" },
			null,
		);
	}
	await requeueStaleStorageJobs(env, db, now);
}
