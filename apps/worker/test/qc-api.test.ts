// QC end to end inside workerd, with the container swapped for a recording
// runner (apps/worker/qc/runner.ts) and the queue captured: queueing (upload,
// import and manual triggers), starting a run, the signed callback carrying
// measurements parsed from real ffmpeg output, the stored report and badge,
// the event, the team-wide list, the profile, and key-constraint leaks.
import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiKeySecretResponse } from "#shared/api.ts";
import type { Upload } from "#shared/contract.ts";
import type { QcBadge, QcReport, QcRun } from "#shared/operations/qc.ts";
import {
	DEFAULT_QC_PROFILE,
	detectParams,
	parseAnalysis,
	parseProbe,
	QC_CHECK_IDS,
	QC_SIGNATURE_HEADER,
	type QcCallbackPayload,
	type QcMeasurements,
	type QcRunnerRequest,
	signQcCallback,
} from "#shared/qc.ts";
import { getDb } from "../db/client.ts";
import { qcProfiles, qcRuns } from "../db/schema/qc.ts";
import { events, videoFiles } from "../db/schema.ts";
import blackProbe from "../qc/fixtures/black.probe.json?raw";
import blackErr from "../qc/fixtures/black.stderr.txt?raw";
import loudProbe from "../qc/fixtures/loud.probe.json?raw";
import loudErr from "../qc/fixtures/loud.stderr.txt?raw";
import nominalProbe from "../qc/fixtures/nominal.probe.json?raw";
import nominalErr from "../qc/fixtures/nominal.stderr.txt?raw";
import { enqueueQcAfterUpload, handleQcBatch } from "../qc/jobs.ts";
import type { QcRunner } from "../qc/runner.ts";
import {
	ADMIN,
	call,
	createFolder,
	createVersion,
	createVideo,
	json,
	MEMBER,
	resetTables,
	setup,
	VIEWER,
} from "./api-helpers.ts";
import { FakeCloud, mediaApi } from "./media-fixtures.ts";

const API_HOST = "kinema-api.test";
const TOKEN = "f".repeat(64);

function measurements(probeJson: string, stderr: string): QcMeasurements {
	const probe = parseProbe(JSON.parse(probeJson));
	return {
		probe,
		analysis: parseAnalysis(stderr, probe, QC_CHECK_IDS, detectParams(DEFAULT_QC_PROFILE)),
		ffmpegVersion: "ffmpeg version 9.1",
	};
}
const LOUD = measurements(loudProbe, loudErr);
const NOMINAL = measurements(nominalProbe, nominalErr);
const BLACK = measurements(blackProbe, blackErr);

// ---------------------------------------------------------------------------
// Seams

class FakeMessage {
	id = crypto.randomUUID();
	timestamp = new Date();
	attempts = 1;
	acked = false;
	retryDelay: number | null = null;
	constructor(public body: unknown) {}
	ack() {
		this.acked = true;
	}
	retry(options?: { delaySeconds?: number }) {
		this.retryDelay = options?.delaySeconds ?? 0;
	}
}
const asMessages = (list: FakeMessage[]) => list as unknown as Message<unknown>[];

function world() {
	const sent: { kind: string; runId: string }[] = [];
	const queue = {
		send: async (message: { kind: string; runId: string }) => {
			sent.push(message);
		},
		sendBatch: async () => {},
	} as unknown as Queue;
	const qcEnv = { ...env, WEBHOOK_QUEUE: queue } as Env;
	const requests: QcRunnerRequest[] = [];
	let failWith: Error | null = null;
	const runner: QcRunner = {
		name: "recording",
		async start(request) {
			if (failWith) throw failWith;
			requests.push(request);
		},
	};
	/** Delivers every queued message to the consumer, as the queue would. */
	async function consume(overrides: { runner?: QcRunner | null } = {}): Promise<FakeMessage[]> {
		const batch = sent.splice(0).map((m) => new FakeMessage(m));
		await handleQcBatch(asMessages(batch), qcEnv, {
			runner,
			presign: async (_env, key) => `https://acct.r2.cloudflarestorage.com/kinema/${key}?X-Amz-Signature=sig`,
			token: () => TOKEN,
			...overrides,
		});
		return batch;
	}
	return {
		sent,
		qcEnv,
		requests,
		consume,
		failNextStarts(error: Error | null) {
			failWith = error;
		},
	};
}

/** The runner's signed POST to the callback URL. */
async function callback(runId: string, payload: QcCallbackPayload, token = TOKEN): Promise<Response> {
	const body = JSON.stringify(payload);
	return await call(`/webhooks/qc/${runId}`, {
		method: "POST",
		body: payload,
		headers: { [QC_SIGNATURE_HEADER]: await signQcCallback(token, body, Date.now() / 1000) },
	});
}

async function readyFile(videoId: string, role: "source" | "proxy", filename = `${role}.mov`) {
	await getDb(env)
		.update(videoFiles)
		.set({ status: "ready", key: `cuts/${videoId}/${role}/${filename}`, filename, sizeBytes: 1000 })
		.where(eq(videoFiles.videoId, videoId))
		.run();
	// The update above touches both rows; put the other role back.
	await getDb(env)
		.update(videoFiles)
		.set({ status: "missing", key: null, filename: null, sizeBytes: null })
		.where(eq(videoFiles.role, role === "source" ? "proxy" : "source"))
		.run();
}

const qcOf = (videoId: string, as = ADMIN) =>
	json<{ report: QcReport | null; run: QcRun | null }>(`/api/videos/${videoId}/qc`, { as });

async function startManual(videoId: string, envOverrides: Partial<Env>, body: unknown = {}) {
	return await json<{ run: QcRun }>(`/api/videos/${videoId}/qc`, { method: "POST", body, envOverrides }, 202);
}

beforeEach(async () => {
	await resetTables();
	const db = getDb(env);
	await db.delete(qcRuns);
	await db.delete(qcProfiles);
});

async function cut(folderTitle = "Launch") {
	await setup();
	const folder = await createFolder(folderTitle);
	const video = await createVideo(folder.id, { kind: "cut", title: "Launch film" });
	return { folder, video };
}

// ---------------------------------------------------------------------------

describe("a QC run, start to finish", () => {
	it("queues, starts the runner with a presigned URL and token, then stores the signed result", async () => {
		const { video } = await cut();
		await readyFile(video.id, "source");
		const w = world();

		const { run } = await startManual(video.id, { WEBHOOK_QUEUE: w.qcEnv.WEBHOOK_QUEUE });
		expect(run).toMatchObject({ videoId: video.id, role: "source", trigger: "manual", status: "queued" });
		expect(w.sent).toEqual([{ kind: "qc", runId: run.id }]);

		const [message] = await w.consume();
		expect(message?.acked).toBe(true);
		expect(w.requests).toHaveLength(1);
		const request = w.requests[0];
		expect(request).toMatchObject({
			runId: run.id,
			url: `https://acct.r2.cloudflarestorage.com/kinema/cuts/${video.id}/source/source.mov?X-Amz-Signature=sig`,
			callbackUrl: `https://kinema-api.example.com/webhooks/qc/${run.id}`,
			token: TOKEN,
			params: detectParams(DEFAULT_QC_PROFILE),
		});
		expect(request?.checks).toEqual([...QC_CHECK_IDS]);
		expect((await qcOf(video.id)).run?.status).toBe("running");

		const res = await callback(run.id, { runId: run.id, ok: true, measurements: LOUD, elapsedMs: 4200 });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true, status: "completed", summary: "fail" });

		const { report, run: latest } = await qcOf(video.id);
		expect(latest).toMatchObject({ id: run.id, status: "completed", summary: "fail" });
		expect(report).toMatchObject({
			runId: run.id,
			role: "source",
			summary: "fail",
			profileKind: "cut",
			loudnessPreset: "web",
			ffmpegVersion: "ffmpeg version 9.1",
			durationSeconds: 6,
		});
		expect(report?.checks.map((c) => c.id)).toEqual([...QC_CHECK_IDS]);
		expect(report?.checks.find((c) => c.id === "loudness")).toMatchObject({
			status: "fail",
			measured: { integratedLufs: -5.8 },
		});

		const [event] = await getDb(env).select().from(events).where(eq(events.type, "video.qc.completed")).all();
		expect(event?.videoId).toBe(video.id);
		expect(event?.data).toMatchObject({
			qc: { run: { id: run.id, status: "completed" }, badge: { summary: "fail", failing: ["loudness"] } },
		});

		// The token was single-use: a replay finds no run waiting.
		const replay = await callback(run.id, { runId: run.id, ok: true, measurements: NOMINAL, elapsedMs: 1 });
		expect(replay.status).toBe(404);
		expect((await qcOf(video.id)).report?.summary).toBe("fail");
	});

	it("refuses a callback with a bad signature, a wrong run id or a malformed body", async () => {
		const { video } = await cut();
		await readyFile(video.id, "source");
		const w = world();
		const { run } = await startManual(video.id, { WEBHOOK_QUEUE: w.qcEnv.WEBHOOK_QUEUE });
		await w.consume();

		const forged = await callback(
			run.id,
			{ runId: run.id, ok: true, measurements: NOMINAL, elapsedMs: 1 },
			"0".repeat(64),
		);
		expect(forged.status).toBe(401);
		const unsigned = await call(`/webhooks/qc/${run.id}`, {
			method: "POST",
			body: { runId: run.id, ok: false, error: "x", elapsedMs: 1 },
		});
		expect(unsigned.status).toBe(401);
		const otherRun = await callback(run.id, { runId: "someone-else", ok: false, error: "x", elapsedMs: 1 });
		expect(otherRun.status).toBe(400);
		const junk = await callback(run.id, {
			runId: run.id,
			ok: true,
			measurements: {} as QcMeasurements,
			elapsedMs: 1,
		});
		expect(junk.status).toBe(400);
		expect((await qcOf(video.id)).run?.status).toBe("running");
		expect((await call("/webhooks/qc/no-such-run", { method: "POST", body: {} })).status).toBe(404);
	});

	it("records a runner's failure as a failed run and still emits the event", async () => {
		const { video } = await cut();
		await readyFile(video.id, "source");
		const w = world();
		const { run } = await startManual(video.id, { WEBHOOK_QUEUE: w.qcEnv.WEBHOOK_QUEUE });
		await w.consume();
		const res = await callback(run.id, {
			runId: run.id,
			ok: false,
			error: "ffmpeg failed (1): moov atom not found",
			elapsedMs: 900,
		});
		expect(res.status).toBe(200);
		const { report, run: latest } = await qcOf(video.id);
		expect(report).toBeNull();
		expect(latest).toMatchObject({
			status: "failed",
			error: "ffmpeg failed (1): moov atom not found",
			summary: null,
		});
		const [event] = await getDb(env).select().from(events).where(eq(events.type, "video.qc.completed")).all();
		expect(event?.data).toMatchObject({ qc: { run: { status: "failed" }, badge: null } });
	});
});

describe("triggers", () => {
	it("an upload of either role queues a run on the source when there is one, without duplicates", async () => {
		const { video } = await cut();
		const w = world();
		const db = getDb(env);
		const actor = { userId: "u", keyId: null };

		// Only the proxy so far: QC checks the proxy.
		await readyFile(video.id, "proxy");
		await enqueueQcAfterUpload(w.qcEnv, db, video.id, "proxy", "upload", actor);
		const [first] = await db.select().from(qcRuns).all();
		expect(first).toMatchObject({ role: "proxy", trigger: "upload", status: "queued" });

		// The source arrives (an import): a source run replaces the proxy one.
		await db
			.update(videoFiles)
			.set({ status: "ready", key: `cuts/${video.id}/source/a.mov` })
			.where(eq(videoFiles.role, "source"))
			.run();
		await enqueueQcAfterUpload(w.qcEnv, db, video.id, "source", "import", actor);
		const runs = await db.select().from(qcRuns).all();
		expect(runs.map((r) => [r.role, r.trigger, r.status]).sort()).toEqual([
			["proxy", "upload", "superseded"],
			["source", "import", "queued"],
		]);

		// The proxy is re-uploaded: the source is still what QC checks, and it already has a run.
		await enqueueQcAfterUpload(w.qcEnv, db, video.id, "proxy", "upload", actor);
		expect(await db.select().from(qcRuns).all()).toHaveLength(2);
		expect(w.sent).toHaveLength(2);
	});

	it.each(["enabled", "disabled"])("completes an upload with automatic QC %s", async (mode) => {
		const cloud = new FakeCloud();
		cloud.install();
		try {
			const { video } = await cut();
			const w = world();
			const api = mediaApi({
				WEBHOOK_QUEUE: w.qcEnv.WEBHOOK_QUEUE,
				...(mode === "disabled" ? { QC_CONTAINER: undefined, QC_RUNNER_URL: "" } : {}),
			});
			const { upload } = await api.json<{ upload: Upload }>(
				`/api/videos/${video.id}/files/source/uploads`,
				{
					method: "POST",
					as: MEMBER,
					body: { filename: "Final.mov", contentType: "video/quicktime", sizeBytes: 500 },
				},
				201,
			);
			const base = `/api/uploads/${encodeURIComponent(upload.uploadId)}`;
			const { parts } = await api.json<{ parts: { partNumber: number; url: string }[] }>(`${base}/parts`, {
				method: "POST",
				as: MEMBER,
				body: { partNumbers: [1] },
			});
			const etag = await cloud.putPart(parts[0]?.url ?? "", 500);
			await api.json(`${base}/complete`, {
				method: "POST",
				as: MEMBER,
				body: { parts: [{ partNumber: 1, etag }] },
			});

			const runs = await getDb(env).select().from(qcRuns).all();
			if (mode === "disabled") {
				expect(runs).toEqual([]);
				expect(w.sent.filter((m) => m.kind === "qc")).toEqual([]);
				const manual = await api.call(`/api/videos/${video.id}/qc`, { method: "POST" });
				expect(manual.status).toBe(503);
				expect(await manual.json()).toMatchObject({ error: { code: "qc_not_configured" } });
				expect(await qcOf(video.id)).toEqual({ report: null, run: null });
				return;
			}
			expect(runs).toEqual([
				expect.objectContaining({
					videoId: video.id,
					role: "source",
					trigger: "upload",
					status: "queued",
					fileKey: `cuts/${video.id}/source/Final.mov`,
				}),
			]);
			expect(w.sent.filter((m) => m.kind === "qc")).toEqual([{ kind: "qc", runId: runs[0]?.id }]);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("refuses a re-run until there is a file to check", async () => {
		const { video } = await cut();
		const w = world();
		const res = await call(`/api/videos/${video.id}/qc`, {
			method: "POST",
			body: {},
			envOverrides: { WEBHOOK_QUEUE: w.qcEnv.WEBHOOK_QUEUE },
		});
		expect(res.status).toBe(409);
		expect(((await res.json()) as { error: { code: string } }).error.code).toBe("not_ready");
		const proxy = await call(`/api/videos/${video.id}/qc`, { method: "POST", body: { role: "proxy" } });
		expect(proxy.status).toBe(409);
	});

	it("a re-run supersedes the running run; the old run's late result is refused", async () => {
		const { video } = await cut();
		await readyFile(video.id, "source");
		const w = world();
		const first = (await startManual(video.id, { WEBHOOK_QUEUE: w.qcEnv.WEBHOOK_QUEUE })).run;
		await w.consume();
		const second = (await startManual(video.id, { WEBHOOK_QUEUE: w.qcEnv.WEBHOOK_QUEUE })).run;
		expect(second.id).not.toBe(first.id);

		const late = await callback(first.id, { runId: first.id, ok: true, measurements: LOUD, elapsedMs: 1 });
		expect(late.status).toBe(404);
		const [message] = await w.consume();
		expect(message?.acked).toBe(true);
		expect(w.requests.map((r) => r.runId)).toEqual([first.id, second.id]);
		await callback(second.id, { runId: second.id, ok: true, measurements: NOMINAL, elapsedMs: 1 });
		const { report } = await qcOf(video.id);
		expect(report).toMatchObject({ runId: second.id, summary: "pass" });
		const statuses = await getDb(env)
			.select({ id: qcRuns.id, status: qcRuns.status, latest: qcRuns.latest })
			.from(qcRuns)
			.all();
		expect(statuses.find((r) => r.id === first.id)).toMatchObject({ status: "superseded", latest: false });
		expect(statuses.find((r) => r.id === second.id)).toMatchObject({ status: "completed", latest: true });
	});
});

describe("starting runs", () => {
	it("retries a runner that won't start, then fails the run", async () => {
		const { video } = await cut();
		await readyFile(video.id, "source");
		const w = world();
		await startManual(video.id, { WEBHOOK_QUEUE: w.qcEnv.WEBHOOK_QUEUE });
		w.failNextStarts(new Error("max_instances reached"));
		const pending = [...w.sent];
		const [message] = await w.consume();
		expect(message?.retryDelay).toBe(30);
		expect((await qcOf(video.id)).run?.status).toBe("queued");

		// Four more deliveries: the fifth failure is final.
		for (let attempt = 2; attempt <= 5; attempt++) {
			w.sent.push(...pending);
			await w.consume();
		}
		expect((await qcOf(video.id)).run).toMatchObject({
			status: "failed",
			error: "The checks couldn't start: max_instances reached",
		});
	});

	it("fails the run when no runner is configured, and when the file changed meanwhile", async () => {
		const { video } = await cut();
		await readyFile(video.id, "source");
		const w = world();
		await startManual(video.id, { WEBHOOK_QUEUE: w.qcEnv.WEBHOOK_QUEUE });
		await w.consume({ runner: null });
		expect((await qcOf(video.id)).run).toMatchObject({
			status: "failed",
			error: "Quality checks aren't set up on this server.",
		});

		await startManual(video.id, { WEBHOOK_QUEUE: w.qcEnv.WEBHOOK_QUEUE });
		await readyFile(video.id, "source", "replaced.mov");
		await w.consume();
		expect((await qcOf(video.id)).run?.error).toBe("The file changed before the checks started.");
	});
});

describe("judging context and profiles", () => {
	it("compares a new version's duration with the previous version's measured one", async () => {
		const { video } = await cut();
		await readyFile(video.id, "source");
		const w = world();
		const v1 = (await startManual(video.id, { WEBHOOK_QUEUE: w.qcEnv.WEBHOOK_QUEUE })).run;
		await w.consume();
		await callback(v1.id, { runId: v1.id, ok: true, measurements: BLACK, elapsedMs: 1 }); // 7 s

		const v2 = await createVersion(video.id);
		await readyFile(v2.id, "source");
		const run = (await startManual(v2.id, { WEBHOOK_QUEUE: w.qcEnv.WEBHOOK_QUEUE })).run;
		await w.consume();
		await callback(run.id, { runId: run.id, ok: true, measurements: NOMINAL, elapsedMs: 1 }); // 6 s
		const duration = (await qcOf(v2.id)).report?.checks.find((c) => c.id === "duration");
		expect(duration).toMatchObject({
			status: "info",
			measured: { durationSeconds: 6, previousVersionNumber: 1, versionDeltaSeconds: -1 },
		});
	});

	it("reads and changes the team profile; new thresholds judge the next run", async () => {
		const { video } = await cut();
		const initial = await json<{ isDefault: boolean; etag: string; profile: typeof DEFAULT_QC_PROFILE }>(
			"/api/qc/profile",
			{ as: VIEWER },
		);
		expect(initial).toMatchObject({ isDefault: true, etag: "0", profile: DEFAULT_QC_PROFILE });

		expect(
			(
				await call("/api/qc/profile", {
					method: "PATCH",
					as: MEMBER,
					body: { loudness: { preset: "broadcast" } },
				})
			).status,
		).toBe(403);
		const stale = await call("/api/qc/profile", {
			method: "PATCH",
			body: { loudness: { preset: "broadcast" } },
			headers: { "if-match": '"12345"' },
		});
		expect(stale.status).toBe(412);
		const updated = await json<{ isDefault: boolean; etag: string; profile: typeof DEFAULT_QC_PROFILE }>(
			"/api/qc/profile",
			{
				method: "PATCH",
				body: { loudness: { preset: "broadcast" }, black: { failSeconds: 0.5 } },
				headers: { "if-match": '"0"' },
			},
		);
		expect(updated.isDefault).toBe(false);
		expect(updated.profile.loudness).toEqual({
			preset: "broadcast",
			integratedLufs: -23,
			toleranceLu: 0.5,
			failToleranceLu: 1,
			truePeakMaxDbtp: -1,
			truePeakOver: "fail",
		});
		expect(updated.profile.black.failSeconds).toBe(0.5);
		expect(updated.profile.colour).toEqual(DEFAULT_QC_PROFILE.colour);

		const custom = await json<{ profile: typeof DEFAULT_QC_PROFILE }>("/api/qc/profile", {
			method: "PATCH",
			body: { loudness: { integratedLufs: -16 } },
		});
		expect(custom.profile.loudness).toMatchObject({
			preset: "custom",
			integratedLufs: -16,
			toleranceLu: 0.5,
		});
		const reset = await json<{ profile: typeof DEFAULT_QC_PROFILE }>("/api/qc/profile", {
			method: "PATCH",
			body: { reset: true, loudness: { preset: "broadcast" } },
		});
		expect(reset.profile.black).toEqual(DEFAULT_QC_PROFILE.black);
		expect(
			(await call("/api/qc/profile", { method: "PATCH", body: { loudness: { integratedLufs: 5 } } })).status,
		).toBe(400);
		expect((await call("/api/qc/profile", { method: "PATCH", body: { nonsense: true } })).status).toBe(400);

		// -14.2 LUFS passes web but fails broadcast.
		await readyFile(video.id, "source");
		const w = world();
		const run = (await startManual(video.id, { WEBHOOK_QUEUE: w.qcEnv.WEBHOOK_QUEUE })).run;
		await w.consume();
		await callback(run.id, { runId: run.id, ok: true, measurements: NOMINAL, elapsedMs: 1 });
		const { report } = await qcOf(video.id);
		expect(report).toMatchObject({ loudnessPreset: "broadcast", summary: "fail" });
	});

	it("judges raw clips with the lighter profile", async () => {
		await setup();
		const folder = await createFolder("Footage");
		const raw = await createVideo(folder.id, { kind: "raw", title: "A001_C003" });
		await readyFile(raw.id, "source");
		const w = world();
		const run = (await startManual(raw.id, { WEBHOOK_QUEUE: w.qcEnv.WEBHOOK_QUEUE })).run;
		await w.consume();
		await callback(run.id, { runId: run.id, ok: true, measurements: LOUD, elapsedMs: 1 });
		const { report } = await qcOf(raw.id);
		expect(report).toMatchObject({ profileKind: "raw", summary: "pass" });
		expect(report?.checks.find((c) => c.id === "loudness")?.status).toBe("info");
	});
});

describe("GET /qc and key constraints", () => {
	async function twoFolders() {
		await setup();
		const a = await createFolder("Needle A");
		const b = await createFolder("Needle B");
		const cutA = await createVideo(a.id, { kind: "cut", title: "Cut A" });
		const cutB = await createVideo(b.id, { kind: "cut", title: "Cut B" });
		const w = world();
		for (const [video, m] of [
			[cutA, LOUD],
			[cutB, NOMINAL],
		] as const) {
			await readyFile(video.id, "source");
			const run = (await startManual(video.id, { WEBHOOK_QUEUE: w.qcEnv.WEBHOOK_QUEUE })).run;
			await w.consume();
			await callback(run.id, { runId: run.id, ok: true, measurements: m, elapsedMs: 1 });
		}
		return { a, b, cutA, cutB, w };
	}
	type Row = { video: { id: string }; qc: QcBadge };

	it("lists the latest result per video with status, check, folder and kind filters", async () => {
		const { a, cutA, cutB } = await twoFolders();
		const all = await json<{ data: Row[] }>("/api/qc");
		expect(all.data.map((r) => r.video.id).sort()).toEqual([cutA.id, cutB.id].sort());
		const fails = await json<{ data: Row[] }>("/api/qc?status=fail");
		expect(fails.data.map((r) => [r.video.id, r.qc.failing])).toEqual([[cutA.id, ["loudness"]]]);
		expect((await json<{ data: Row[] }>("/api/qc?status=pass")).data.map((r) => r.video.id)).toEqual([
			cutB.id,
		]);
		expect((await json<{ data: Row[] }>("/api/qc?check=loudness")).data.map((r) => r.video.id)).toEqual([
			cutA.id,
		]);
		expect((await json<{ data: Row[] }>("/api/qc?check=flash")).data).toEqual([]);
		expect((await json<{ data: Row[] }>(`/api/qc?ancestor=${a.id}`)).data.map((r) => r.video.id)).toEqual([
			cutA.id,
		]);
		expect((await json<{ data: Row[] }>(`/api/qc?folder=${a.id}&kind=raw`)).data).toEqual([]);
		const page = await json<{ data: Row[]; nextCursor: string | null }>("/api/qc?limit=1");
		expect(page.data).toHaveLength(1);
		expect(page.nextCursor).not.toBeNull();
		expect((await call("/api/qc?status=great")).status).toBe(400);
	});

	it("never shows a folder-limited key anything outside its folders", async () => {
		const { a, cutA, cutB } = await twoFolders();
		const { secret } = await json<ApiKeySecretResponse>(
			"/api/keys",
			{ method: "POST", body: { name: "a only", preset: "full", constraints: { folderIds: [a.id] } } },
			201,
		);
		const as = (path: string, method = "GET", body?: unknown) =>
			call(path, { host: API_HOST, method, body, headers: { authorization: `Bearer ${secret}` } });

		const list = (await (await as("/api/qc")).json()) as { data: Row[] };
		expect(list.data.map((r) => r.video.id)).toEqual([cutA.id]);
		const text = JSON.stringify(await (await as("/api/qc?status=pass")).json());
		expect(text).not.toContain(cutB.id);
		expect((await as(`/api/videos/${cutB.id}/qc`)).status).toBe(404);
		expect((await as(`/api/videos/${cutB.id}/qc`, "POST", {})).status).toBe(404);
		expect((await as(`/api/videos/${cutA.id}/qc`)).status).toBe(200);
		// Team-wide writes are refused to folder-limited keys.
		const patch = await as("/api/qc/profile", "PATCH", { flash: { enabled: false } });
		expect(patch.status).toBe(403);
	});

	it("needs qc:run to re-run and qc:manage (and an admin) to change the profile", async () => {
		const { cutA } = await twoFolders();
		const { secret } = await json<ApiKeySecretResponse>(
			"/api/keys",
			{ method: "POST", body: { name: "reader", preset: "read-only" } },
			201,
		);
		const as = (path: string, method = "GET", body?: unknown) =>
			call(path, { host: API_HOST, method, body, headers: { authorization: `Bearer ${secret}` } });
		expect((await as(`/api/videos/${cutA.id}/qc`)).status).toBe(200);
		expect((await as("/api/qc")).status).toBe(200);
		const rerun = await as(`/api/videos/${cutA.id}/qc`, "POST", {});
		expect(rerun.status).toBe(403);
		expect(((await rerun.json()) as { error: { details: unknown } }).error.details).toEqual({
			missingScopes: ["qc:run"],
		});
		expect((await as("/api/qc/profile", "PATCH", { flash: { enabled: false } })).status).toBe(403);
		// Viewers can't re-run through the app either.
		expect((await call(`/api/videos/${cutA.id}/qc`, { method: "POST", as: VIEWER, body: {} })).status).toBe(
			403,
		);
	});
});
