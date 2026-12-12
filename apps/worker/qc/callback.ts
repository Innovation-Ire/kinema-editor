// POST /webhooks/qc/:runId: where a QC runner posts its result. Outside /api
// (no Access, no API key): the body is HMAC-signed with the run's own token
// (shared/qc.ts signQcCallback), minted when the run started and cleared
// once the result is in, so each token works for one result only.
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { QC_SIGNATURE_HEADER, type QcMeasurements, verifyQcCallback } from "#shared/qc.ts";
import { getDb } from "../db/client.ts";
import { qcRuns } from "../db/schema/qc.ts";
import type { AppEnv } from "../http.ts";
import { completeRun } from "./store.ts";

export const qcCallbackRoutes = new Hono<AppEnv>();

/** Measurements are a few KB; this leaves room for long event lists. */
const MAX_BODY_BYTES = 1_500_000;

const n = z.number().nullable();
const interval = z.object({ startSeconds: z.number(), endSeconds: z.number(), durationSeconds: z.number() });
const tags = z.object({
	primaries: z.string().nullable(),
	transfer: z.string().nullable(),
	matrix: z.string().nullable(),
	range: z.string().nullable(),
});

const measurementsSchema = z.object({
	probe: z.object({
		durationSeconds: n,
		container: z.string().nullable(),
		video: z
			.object({
				index: z.number(),
				codec: z.string().nullable(),
				width: n,
				height: n,
				fps: n,
				frameRate: z.string().nullable(),
				pixelFormat: z.string().nullable(),
				fieldOrder: z.string().nullable(),
				colour: tags,
			})
			.nullable(),
		audio: z
			.array(
				z.object({
					index: z.number(),
					codec: z.string().nullable(),
					channels: n,
					layout: z.string().nullable(),
					sampleRate: n,
				}),
			)
			.max(64),
	}),
	analysis: z.object({
		loudness: z
			.object({ integratedLufs: n, loudnessRangeLu: n, truePeakDbtp: n, streamIndex: z.number() })
			.nullable(),
		black: z.array(interval).max(5000).nullable(),
		freeze: z.array(interval).max(5000).nullable(),
		flashes: z
			.array(
				z.object({
					timeSeconds: z.number(),
					frame: z.number(),
					luma: z.number(),
					before: z.number(),
					after: z.number(),
				}),
			)
			.max(5000)
			.nullable(),
		framesAnalysed: n,
	}),
	ffmpegVersion: z.string().max(300).nullable(),
}) satisfies z.ZodType<QcMeasurements>;

const payloadSchema = z.discriminatedUnion("ok", [
	z.object({
		runId: z.string(),
		ok: z.literal(true),
		measurements: measurementsSchema,
		elapsedMs: z.number(),
	}),
	z.object({ runId: z.string(), ok: z.literal(false), error: z.string(), elapsedMs: z.number() }),
]);

const fail = (code: string, message: string) => ({ ok: false, error: { code, message } });

qcCallbackRoutes.post("/:runId", async (c) => {
	const runId = c.req.param("runId");
	const length = Number(c.req.header("content-length") ?? "0");
	if (length > MAX_BODY_BYTES) return c.json(fail("payload_too_large", "Result too large."), 413);
	const raw = await c.req.text();
	if (raw.length > MAX_BODY_BYTES) return c.json(fail("payload_too_large", "Result too large."), 413);

	const db = getDb(c.env);
	const run = await db.select().from(qcRuns).where(eq(qcRuns.id, runId)).get();
	// No token: the run never started, already has its result, or was superseded.
	if (!run?.token) return c.json(fail("not_found", "No run is waiting for this result."), 404);
	const signed = await verifyQcCallback(run.token, c.req.header(QC_SIGNATURE_HEADER), raw, Date.now() / 1000);
	if (!signed) {
		console.warn("qc callback rejected: bad signature", runId);
		return c.json(fail("invalid_signature", "Invalid signature."), 401);
	}
	let payload: z.infer<typeof payloadSchema>;
	try {
		const parsed = payloadSchema.safeParse(JSON.parse(raw));
		if (!parsed.success || parsed.data.runId !== runId) {
			console.warn("qc callback rejected: bad payload", runId, parsed.error?.issues[0]);
			return c.json(fail("invalid_body", "Not a QC result for this run."), 400);
		}
		payload = parsed.data;
	} catch {
		return c.json(fail("invalid_json", "The body must be JSON."), 400);
	}
	const done = await completeRun(
		c.env,
		db,
		run,
		payload.ok ? { ok: true, measurements: payload.measurements } : { ok: false, error: payload.error },
	);
	if (!done) return c.json({ ok: true, ignored: "not_running" });
	return c.json({ ok: true, status: done.status, summary: done.summary ?? null });
});
