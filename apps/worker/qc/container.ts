// The QC container: a Durable Object with a Cloudflare Container attached
// (wrangler.jsonc `containers`, image apps/qc-runner/Dockerfile). One instance per
// run (`idFromName(runId)`): `run` boots the container, waits for its HTTP
// server, hands over the job and returns as soon as the runner accepts it
// (202). The runner reads the file through the presigned URL, posts the
// result to /webhooks/qc/:runId and exits, which stops the container (and
// the billing). Nothing here waits for the analysis.
//
// Uses the Durable Object Container API (`ctx.container`, types in
// apps/worker/worker-configuration.d.ts) directly rather than the
// @cloudflare/containers helper: its sleepAfter ties the container's life to
// requests through the Durable Object, which a fire-and-forget job never makes.
// With the `default` scheduling policy, image and instance type come from
// wrangler.jsonc; setInactivityTimeout keeps the container running after the
// Durable Object goes idle (at most 6 hours).
import { DurableObject } from "cloudflare:workers";
import type { QcRunnerRequest } from "#shared/qc.ts";
import { QC_CONTAINER_TIMEOUT_MS, QC_RUNNER_PORT } from "./config.ts";

const READY_TIMEOUT_MS = 90_000;
const READY_POLL_MS = 500;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class QcContainer extends DurableObject<Env> {
	/** Starts the container if needed and hands it the run. Throws if it can't (the queue retries). */
	async run(request: QcRunnerRequest): Promise<void> {
		const container = this.ctx.container;
		if (!container)
			throw new Error("QcContainer has no container attached; check wrangler.jsonc containers.");
		if (!container.running) {
			container.start({ enableInternet: true });
			container
				.monitor()
				.catch((error: unknown) => console.warn("qc container stopped with an error", error));
			await container.setInactivityTimeout(QC_CONTAINER_TIMEOUT_MS);
		}
		const port = container.getTcpPort(QC_RUNNER_PORT);
		const deadline = Date.now() + READY_TIMEOUT_MS;
		for (;;) {
			try {
				const health = await port.fetch("http://qc-runner/health");
				if (health.ok) break;
			} catch {
				// Not listening yet.
			}
			if (Date.now() > deadline) throw new Error("The QC container didn't start within 90 seconds.");
			await sleep(READY_POLL_MS);
		}
		const res = await port.fetch("http://qc-runner/run", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(request),
		});
		if (res.status !== 202) {
			throw new Error(`The QC container refused the run: ${res.status} ${(await res.text()).slice(0, 200)}`);
		}
	}
}
