// Storage-class routes: move a file between R2 storage classes (inside the
// request up to INLINE_COPY_MAX_BYTES, else as a queued job), set its camera
// metadata, re-verify its SHA-256, and read a storage job. Registry:
// shared/operations/storage.ts. Jobs run in apps/worker/storage/jobs.ts; R2 class
// moves in apps/worker/storage/tiering.ts.
//
// Key constraints: videoId and storageJobId resolve through
// apps/worker/api/enforce.ts.
import { and, desc, eq, inArray } from "drizzle-orm";
import type { Context } from "hono";
import { Hono } from "hono";
import { normalizeCamera } from "#shared/camera.ts";
import type { FileRole } from "#shared/contract.ts";
import { updateFileBody } from "#shared/schemas/storage.ts";
import type { Db, VideoFileRow } from "../db/client.ts";
import { storageJobs } from "../db/schema/storage.ts";
import { videoFiles } from "../db/schema.ts";
import type { EventActor } from "../events/emit.ts";
import { type AppEnv, apiError, newId } from "../http.ts";
import { emitFileEvent, enqueueStorageJob, toStorageJob } from "../storage/jobs.ts";
import { copyObjectToClass, s3Fetch } from "../storage/tiering.ts";
import { afterResponse, getVideoOr404, parseBody, requireAdmin, requireWrite } from "./access.ts";
import { getFile, parseRole } from "./files.ts";
import { toVideoFile } from "./mappers.ts";
import { emitVideoEvent } from "./video-store.ts";

export const storageClassRoutes = new Hono<AppEnv>();

/** Class moves of files up to this size happen inside the request; larger ones are queued. */
export const INLINE_COPY_MAX_BYTES = 1024 ** 3;

function actorOf(c: Context<AppEnv>): EventActor {
	const principal = c.var.principal;
	return { userId: principal.user.id, keyId: principal.key?.id ?? null };
}

async function activeJob(db: Db, videoId: string, role: FileRole, kind: "storage_class" | "verify") {
	return await db
		.select()
		.from(storageJobs)
		.where(
			and(
				eq(storageJobs.videoId, videoId),
				eq(storageJobs.role, role),
				eq(storageJobs.kind, kind),
				inArray(storageJobs.status, ["queued", "running"]),
			),
		)
		.orderBy(desc(storageJobs.createdAt))
		.get();
}

type JobInsert = typeof storageJobs.$inferInsert;

async function queueJob(
	c: Context<AppEnv>,
	values: Omit<JobInsert, "id" | "createdAt" | "updatedAt" | "status">,
) {
	const db = c.var.db;
	const now = Date.now();
	const id = `sj_${newId()}`;
	const principal = c.var.principal;
	const row = await db
		.insert(storageJobs)
		.values({
			...values,
			id,
			status: "queued",
			requestedByUserId: principal.user.id,
			requestedByKeyId: principal.key?.id ?? null,
			createdAt: now,
			updatedAt: now,
		})
		.returning()
		.get();
	try {
		await enqueueStorageJob(c.env, id);
	} catch (error) {
		console.error("storage job enqueue failed", id, error);
		await db
			.update(storageJobs)
			.set({ status: "failed", error: "Couldn't queue the job.", finishedAt: now, updatedAt: now })
			.where(eq(storageJobs.id, id))
			.run();
		apiError(500, "internal", "Couldn't queue the job. Try again.");
	}
	return row;
}

export function requireReadyFile(
	file: VideoFileRow | undefined,
	role: FileRole,
): VideoFileRow & { key: string } {
	if (!file || file.status !== "ready" || !file.key) {
		apiError(409, "not_ready", `The ${role} file isn't uploaded yet.`);
	}
	return file as VideoFileRow & { key: string };
}

// PATCH /videos/:videoId/files/:role
storageClassRoutes.patch("/videos/:videoId/files/:role", async (c) => {
	const { db, user } = c.var;
	requireWrite(user);
	const role = parseRole(c.req.param("role"));
	const video = await getVideoOr404(db, c.req.param("videoId"));
	const body = await parseBody(c, updateFileBody);
	if (body.storageClass !== undefined) requireAdmin(user);
	let file = await getFile(db, video.id, role);
	if (!file) apiError(409, "not_ready", `The ${role} file isn't uploaded yet.`);

	if (body.camera !== undefined) {
		const camera = body.camera === null ? null : normalizeCamera(body.camera);
		await db
			.update(videoFiles)
			.set({ camera })
			.where(and(eq(videoFiles.videoId, video.id), eq(videoFiles.role, role)))
			.run();
		await emitVideoEvent(c, video, "video.updated", { file: { role, camera } });
	}

	let job = null;
	if (body.storageClass !== undefined && body.storageClass !== file.storageClass) {
		const ready = requireReadyFile(file, role);
		if (await activeJob(db, video.id, role, "storage_class")) {
			apiError(409, "conflict", "This file is already being moved.", {
				hint: "Wait for its storage job (GET /storage/jobs/:storageJobId) to finish.",
			});
		}
		const target = body.storageClass;
		const size = ready.sizeBytes ?? 0;
		if (size <= INLINE_COPY_MAX_BYTES) {
			try {
				await copyObjectToClass(c.env, s3Fetch(c.env), ready.key, target);
			} catch (error) {
				console.error("storage class copy failed", video.id, role, error);
				apiError(502, "storage_error", "Storage didn't move the file. Try again.");
			}
			const previous = ready.storageClass;
			await db
				.update(videoFiles)
				.set({ storageClass: target, storageClassCheckedAt: Date.now() })
				.where(
					and(eq(videoFiles.videoId, video.id), eq(videoFiles.role, role), eq(videoFiles.key, ready.key)),
				)
				.run();
			afterResponse(
				c,
				emitFileEvent(
					c.env,
					db,
					video.id,
					role,
					"file.storage_class.changed",
					{ previous: { storageClass: previous }, via: "api" },
					actorOf(c),
				),
			);
		} else {
			job = toStorageJob(
				await queueJob(c, {
					kind: "storage_class",
					videoId: video.id,
					role,
					key: ready.key,
					targetClass: target,
					bytesTotal: ready.sizeBytes,
				}),
			);
		}
	}
	file = await getFile(db, video.id, role);
	return c.json({ file: toVideoFile(file, role), job });
});

// POST /videos/:videoId/files/:role/verify
storageClassRoutes.post("/videos/:videoId/files/:role/verify", async (c) => {
	const { db, user } = c.var;
	requireAdmin(user);
	const role = parseRole(c.req.param("role"));
	const video = await getVideoOr404(db, c.req.param("videoId"));
	const file = requireReadyFile(await getFile(db, video.id, role), role);
	const existing = await activeJob(db, video.id, role, "verify");
	if (existing && existing.key === file.key) return c.json({ job: toStorageJob(existing) }, 202);
	const row = await queueJob(c, {
		kind: "verify",
		videoId: video.id,
		role,
		key: file.key,
		targetClass: null,
		bytesTotal: file.sizeBytes,
	});
	return c.json({ job: toStorageJob(row) }, 202);
});

// GET /storage/jobs/:storageJobId
storageClassRoutes.get("/storage/jobs/:storageJobId", async (c) => {
	const row = await c.var.db
		.select()
		.from(storageJobs)
		.where(eq(storageJobs.id, c.req.param("storageJobId")))
		.get();
	if (!row) apiError(404, "not_found", "Storage job not found.");
	// Access users skip enforce.ts; the job's video must still exist.
	await getVideoOr404(c.var.db, row.videoId);
	return c.json({ job: toStorageJob(row) });
});
