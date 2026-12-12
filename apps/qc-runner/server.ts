// Kinema QC runner: the HTTP server inside the QC container (Bun).
//
//   GET  /health -> 200 once listening
//   POST /run    { runId, url, callbackUrl, token, checks, params } -> 202
//
// A run probes the file with ffprobe, then streams it once through ffmpeg
// with every requested filter in one graph (shared/qc.ts builds the commands
// and parses their output, exactly as the CLI pre-flight does). The raw
// measurements go back to callbackUrl, HMAC-signed with the run's token; the
// Worker judges them against the team's QC profile. One run per container:
// afterwards the process exits, which stops the container and its billing
// (QC_EXIT_AFTER_JOB=0 keeps it up, for local docker runs).
//
// The presigned URL is a credential: it is never logged, and is scrubbed from
// any ffmpeg output that goes into an error.
import {
	buildAnalysisArgs,
	buildProbeArgs,
	createAnalysisParser,
	parseProbe,
	plannedAnalyses,
	QC_CHECK_IDS,
	QC_SIGNATURE_HEADER,
	type QcCallbackPayload,
	type QcCheckId,
	type QcDetectParams,
	type QcMeasurements,
	type QcRunnerRequest,
	signQcCallback,
	withStreamIndex,
} from "../../shared/qc.ts";

const PORT = Number(process.env.PORT ?? 8080);
const EXIT_AFTER_JOB = process.env.QC_EXIT_AFTER_JOB !== "0";
/** Under the container's 6-hour lifetime, leaving time to report. */
const JOB_TIMEOUT_MS = Number(process.env.QC_JOB_TIMEOUT_MS ?? 5.5 * 60 * 60 * 1000);
const CALLBACK_ATTEMPTS = 6;

function log(event: string, fields: Record<string, unknown> = {}): void {
	process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), event, ...fields })}\n`);
}

/** Removes the input URL (and any stray signature) from text bound for logs or the callback. */
function scrub(text: string, url: string): string {
	return text
		.split(url)
		.join("<input>")
		.replace(/https?:\/\/\S+/g, "<url>")
		.replace(/X-Amz-[A-Za-z]+=[^&\s]+/g, "<redacted>");
}

// ---------------------------------------------------------------------------
// Request validation (no dependencies in the image beyond shared/qc.ts)

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function parseRequest(raw: unknown): QcRunnerRequest | string {
	if (!raw || typeof raw !== "object") return "body must be an object";
	const r = raw as Record<string, unknown>;
	if (typeof r.runId !== "string" || !r.runId) return "runId";
	if (typeof r.url !== "string" || !/^https?:\/\//.test(r.url)) return "url";
	if (typeof r.callbackUrl !== "string" || !/^https?:\/\//.test(r.callbackUrl)) return "callbackUrl";
	if (typeof r.token !== "string" || r.token.length < 32) return "token";
	if (!Array.isArray(r.checks) || !r.checks.every((c) => (QC_CHECK_IDS as readonly unknown[]).includes(c))) {
		return "checks";
	}
	const p = (r.params ?? {}) as Record<string, unknown>;
	const keys = [
		"blackPixelThreshold",
		"blackPictureThreshold",
		"freezeNoiseDb",
		"freezeMinSeconds",
		"flashLumaJump",
		"analysisWidth",
	] as const;
	if (!keys.every((k) => isNum(p[k]))) return "params";
	return {
		runId: r.runId,
		url: r.url,
		callbackUrl: r.callbackUrl,
		token: r.token,
		checks: r.checks as QcCheckId[],
		params: p as unknown as QcDetectParams,
	};
}

// ---------------------------------------------------------------------------
// Measuring

let current: { runId: string; kill: () => void; url: string; request: QcRunnerRequest } | null = null;

async function ffmpegVersion(): Promise<string | null> {
	try {
		const proc = Bun.spawn(["ffmpeg", "-version"], { stdout: "pipe", stderr: "ignore" });
		const text = await new Response(proc.stdout).text();
		return text.split("\n")[0]?.trim() || null;
	} catch {
		return null;
	}
}

/** Lines of a stream, as they arrive. */
async function* lines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
	const decoder = new TextDecoder();
	let buffer = "";
	for await (const chunk of stream) {
		buffer += decoder.decode(chunk, { stream: true });
		let i = buffer.indexOf("\n");
		while (i !== -1) {
			yield buffer.slice(0, i).replace(/\r$/, "");
			buffer = buffer.slice(i + 1);
			i = buffer.indexOf("\n");
		}
	}
	if (buffer) yield buffer;
}

async function measure(request: QcRunnerRequest, signal: AbortSignal): Promise<QcMeasurements> {
	const version = await ffmpegVersion();
	const probeProc = Bun.spawn(["ffprobe", ...buildProbeArgs(request.url)], {
		stdout: "pipe",
		stderr: "pipe",
	});
	const onAbort = () => probeProc.kill();
	signal.addEventListener("abort", onAbort);
	const [probeOut, probeErr, probeCode] = await Promise.all([
		new Response(probeProc.stdout).text(),
		new Response(probeProc.stderr).text(),
		probeProc.exited,
	]);
	signal.removeEventListener("abort", onAbort);
	if (probeCode !== 0)
		throw new Error(`ffprobe failed (${probeCode}): ${scrub(probeErr, request.url).slice(-500)}`);
	const probe = parseProbe(JSON.parse(probeOut));
	log("probe.done", {
		runId: request.runId,
		durationSeconds: probe.durationSeconds,
		video: !!probe.video,
		audio: probe.audio.length,
	});

	const args = buildAnalysisArgs(request.url, probe, request.checks, request.params);
	const planned = plannedAnalyses(probe, request.checks);
	const parser = createAnalysisParser(planned, request.params);
	if (args) {
		const proc = Bun.spawn(["ffmpeg", ...args], { stdout: "ignore", stderr: "pipe" });
		const kill = () => proc.kill();
		signal.addEventListener("abort", kill);
		const tail: string[] = [];
		for await (const line of lines(proc.stderr)) {
			parser.push(line);
			if (!line.includes("lavfi.signalstats") && !line.includes("pts_time")) {
				tail.push(line);
				if (tail.length > 15) tail.shift();
			}
		}
		const code = await proc.exited;
		signal.removeEventListener("abort", kill);
		if (signal.aborted) throw new Error("The checks were stopped before they finished.");
		if (code !== 0)
			throw new Error(`ffmpeg failed (${code}): ${scrub(tail.join("\n"), request.url).slice(-800)}`);
	}
	return {
		probe,
		analysis: withStreamIndex(parser.finish(probe.durationSeconds), probe),
		ffmpegVersion: version,
	};
}

// ---------------------------------------------------------------------------
// Reporting

async function postCallback(request: QcRunnerRequest, payload: QcCallbackPayload): Promise<void> {
	const body = JSON.stringify(payload);
	for (let attempt = 1; attempt <= CALLBACK_ATTEMPTS; attempt++) {
		try {
			const signature = await signQcCallback(request.token, body, Date.now() / 1000);
			const res = await fetch(request.callbackUrl, {
				method: "POST",
				headers: { "content-type": "application/json", [QC_SIGNATURE_HEADER]: signature },
				body,
			});
			if (res.ok) {
				log("callback.sent", { runId: request.runId, status: res.status, attempt });
				return;
			}
			if (res.status < 500 && res.status !== 429) {
				log("callback.refused", {
					runId: request.runId,
					status: res.status,
					body: (await res.text()).slice(0, 200),
				});
				return;
			}
			log("callback.retry", { runId: request.runId, status: res.status, attempt });
		} catch (error) {
			log("callback.retry", { runId: request.runId, error: String(error), attempt });
		}
		await Bun.sleep(2000 * 2 ** (attempt - 1));
	}
	log("callback.gave_up", { runId: request.runId });
}

async function runJob(request: QcRunnerRequest): Promise<void> {
	const started = Date.now();
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), JOB_TIMEOUT_MS);
	current = { runId: request.runId, kill: () => controller.abort(), url: request.url, request };
	log("run.started", { runId: request.runId, checks: request.checks });
	let payload: QcCallbackPayload;
	try {
		const measurements = await measure(request, controller.signal);
		payload = { runId: request.runId, ok: true, measurements, elapsedMs: Date.now() - started };
	} catch (error) {
		const message = scrub(error instanceof Error ? error.message : String(error), request.url);
		log("run.failed", { runId: request.runId, error: message });
		payload = { runId: request.runId, ok: false, error: message, elapsedMs: Date.now() - started };
	} finally {
		clearTimeout(timer);
	}
	await postCallback(request, payload);
	log("run.finished", { runId: request.runId, ok: payload.ok, elapsedMs: payload.elapsedMs });
	current = null;
	if (EXIT_AFTER_JOB) process.exit(0);
}

// The platform sends SIGTERM before stopping a container (rollouts, limits):
// report the run as failed so the Worker doesn't wait for hours.
process.on("SIGTERM", () => {
	const job = current;
	if (!job) process.exit(0);
	job.kill();
	const payload: QcCallbackPayload = {
		runId: job.runId,
		ok: false,
		error: "The QC container was stopped before the checks finished.",
		elapsedMs: 0,
	};
	void postCallback(job.request, payload).finally(() => process.exit(0));
});

Bun.serve({
	port: PORT,
	async fetch(req) {
		const { pathname } = new URL(req.url);
		if (req.method === "GET" && pathname === "/health")
			return Response.json({ ok: true, busy: current !== null });
		if (req.method === "POST" && pathname === "/run") {
			if (current) return Response.json({ error: "busy", runId: current.runId }, { status: 409 });
			let raw: unknown;
			try {
				raw = await req.json();
			} catch {
				return Response.json({ error: "body must be JSON" }, { status: 400 });
			}
			const request = parseRequest(raw);
			if (typeof request === "string") return Response.json({ error: `invalid ${request}` }, { status: 400 });
			void runJob(request);
			return Response.json({ accepted: true, runId: request.runId }, { status: 202 });
		}
		return Response.json({ error: "not found" }, { status: 404 });
	},
});
log("listening", { port: PORT });
