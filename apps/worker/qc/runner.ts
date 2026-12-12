// Where a QC run executes. The Worker only ever starts a run and later
// receives its signed callback, so a runner is one method. Three exist:
// - the Cloudflare Container (production): a Durable Object per run;
// - any qc-runner over HTTP (QC_RUNNER_URL; local docker);
// - test doubles (apps/worker/test/qc-*.test.ts).
// None waits for the result: the runner answers 202 and posts back later.
import type { QcRunnerRequest } from "#shared/qc.ts";
import type { QcEnv } from "./config.ts";

export interface QcRunner {
	/** For logs and run errors. */
	readonly name: string;
	/** Hands the run over; resolves once the runner has accepted it. Throws if it couldn't. */
	start(request: QcRunnerRequest): Promise<void>;
}

/** One container per run: the Durable Object named after the run id. */
export function containerRunner(namespace: NonNullable<QcEnv["QC_CONTAINER"]>): QcRunner {
	return {
		name: "container",
		async start(request) {
			const stub = namespace.get(namespace.idFromName(request.runId));
			await stub.run(request);
		},
	};
}

/** A qc-runner reachable over HTTP: POST {base}/run answers 202. */
export function httpRunner(baseUrl: string, fetcher: typeof fetch = fetch): QcRunner {
	const base = baseUrl.replace(/\/+$/, "");
	return {
		name: "http",
		async start(request) {
			const res = await fetcher(`${base}/run`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(request),
			});
			if (res.status !== 202) {
				throw new Error(`The QC runner answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
			}
		},
	};
}

/** QC_RUNNER_URL, else the container binding, else null (QC isn't set up here). */
export function resolveQcRunner(env: Env): QcRunner | null {
	const qc = env as QcEnv;
	if (qc.QC_RUNNER_URL) return httpRunner(qc.QC_RUNNER_URL);
	if (qc.QC_CONTAINER) return containerRunner(qc.QC_CONTAINER);
	return null;
}
