// QC settings and the optional bindings the QC area reads. They are optional
// here because local dev, tests and the desktop app run without the container
// (and usually without QC_RUNNER_URL), whatever the generated Env says.
import { configuredOrigin } from "../mcp/site.ts";
import type { QcContainer } from "./container.ts";

export type QcEnv = Env & {
	/** The Cloudflare Container Durable Object (wrangler.jsonc `containers`). */
	QC_CONTAINER?: DurableObjectNamespace<QcContainer>;
	/**
	 * Local development: a qc-runner reachable over HTTP (e.g. `docker run -p
	 * 8787:8080 kinema-qc-runner` -> http://localhost:8787). Wins over QC_CONTAINER.
	 */
	QC_RUNNER_URL?: string;
	/** Where the runner posts results; default API_ORIGIN. Locally e.g. http://host.docker.internal:5296. */
	QC_CALLBACK_ORIGIN?: string;
};

/** Queue messages for QC carry this kind; apps/worker/index.ts routes them to handleQcBatch. */
export const QC_MESSAGE_KIND = "qc";

/** The runner may queue behind others and read a 90 GB file for a while. */
export const QC_INPUT_URL_TTL_SECONDS = 12 * 60 * 60;

/** The container stays up this long after its Durable Object goes idle (the platform maximum). */
export const QC_CONTAINER_TIMEOUT_MS = 6 * 60 * 60 * 1000;

/** A run with no result this long after it was queued is marked failed. */
export const QC_STALE_AFTER_MS = 7 * 60 * 60 * 1000;

/** Queue deliveries before a run that can't start is marked failed. */
export const QC_MAX_START_ATTEMPTS = 5;

/** Port the qc-runner HTTP server listens on inside the container. */
export const QC_RUNNER_PORT = 8080;

/** Throws when neither QC_CALLBACK_ORIGIN nor API_ORIGIN is set: the run then fails to start, saying why. */
export function qcCallbackUrl(env: Env, runId: string): string {
	const origin = configuredOrigin((env as QcEnv).QC_CALLBACK_ORIGIN) ?? configuredOrigin(env.API_ORIGIN);
	if (!origin) throw new Error("set API_ORIGIN (or QC_CALLBACK_ORIGIN) so the runner can post its results");
	return `${origin}/webhooks/qc/${encodeURIComponent(runId)}`;
}
