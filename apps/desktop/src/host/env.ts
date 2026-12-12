// Builds the Worker's `env` from wrangler.jsonc, so a binding another
// workstream adds shows up locally without a desktop change: D1 → node:sqlite,
// R2 → the filesystem store, Queues → in-process queues feeding the Worker's
// own queue() handler, Durable Objects → the Worker's real classes in process,
// rate limiters → no-op, Workers AI / Vectorize and anything unknown → a
// binding that throws "unavailable locally" (features degrade the way they do
// when those services fail).
import { type DurableObjectClass, LocalDurableObjectNamespace } from "./durable-objects.ts";
import { DEFAULT_QUEUE_SETTINGS, LocalQueue, type MessageBatch } from "./queues.ts";

/** The parts of wrangler.jsonc the host reads. */
export type WranglerConfig = {
	vars?: Record<string, string>;
	d1_databases?: { binding: string }[];
	r2_buckets?: { binding: string; bucket_name?: string }[];
	queues?: {
		producers?: { binding: string; queue: string }[];
		consumers?: {
			queue: string;
			max_batch_size?: number;
			max_batch_timeout?: number;
			max_retries?: number;
			retry_delay?: number;
			dead_letter_queue?: string;
		}[];
	};
	durable_objects?: { bindings?: { name: string; class_name: string }[] };
	ratelimits?: { name: string }[];
	ai?: { binding: string };
	vectorize?: { binding: string; index_name?: string }[];
	kv_namespaces?: { binding: string }[];
	services?: { binding: string }[];
	triggers?: { crons?: string[] };
};

export class UnavailableBindingError extends Error {
	constructor(binding: string, kind: string) {
		super(`${kind} (${binding}) is not available in Kinema Desktop's local mode.`);
		this.name = "UnavailableBindingError";
	}
}

/** Any property access is a function that rejects; `then` stays undefined so it is not a thenable. */
export function unavailableBinding(binding: string, kind: string): unknown {
	return new Proxy(
		{},
		{
			get(_target, prop) {
				if (prop === "then" || typeof prop === "symbol") return undefined;
				return async () => {
					throw new UnavailableBindingError(binding, kind);
				};
			},
		},
	);
}

export type LocalEnvParts = {
	env: Record<string, unknown>;
	queues: Map<string, LocalQueue>;
	namespaces: LocalDurableObjectNamespace[];
	close(): void;
};

export type LocalEnvOptions = {
	wrangler: WranglerConfig;
	/** D1Database-compatible (src/host/d1.ts). */
	db: unknown;
	/** R2Bucket-compatible (src/host/r2-store.ts). */
	bucket: unknown;
	/** apps/worker/index.ts: exported Durable Object classes and the default handler. */
	workerModule: Record<string, unknown>;
	/** Secrets and overrides; wins over wrangler `vars`. */
	vars: Record<string, string>;
	/** Delivers a batch to the Worker's queue() handler. */
	consumeQueue(batch: MessageBatch, env: Record<string, unknown>): Promise<void>;
	onError(scope: string, error: unknown): void;
};

export function createLocalEnv(opts: LocalEnvOptions): LocalEnvParts {
	const { wrangler } = opts;
	const env: Record<string, unknown> = { ...(wrangler.vars ?? {}), ...opts.vars };
	const queues = new Map<string, LocalQueue>();
	const namespaces: LocalDurableObjectNamespace[] = [];

	for (const [i, d1] of (wrangler.d1_databases ?? []).entries()) {
		env[d1.binding] = i === 0 ? opts.db : unavailableBinding(d1.binding, "A second D1 database");
	}
	for (const [i, r2] of (wrangler.r2_buckets ?? []).entries()) {
		env[r2.binding] = i === 0 ? opts.bucket : unavailableBinding(r2.binding, "A second R2 bucket");
	}
	const consumers = new Map((wrangler.queues?.consumers ?? []).map((c) => [c.queue, c]));
	for (const producer of wrangler.queues?.producers ?? []) {
		let queue = queues.get(producer.queue);
		if (!queue) {
			const consumer = consumers.get(producer.queue);
			const retryDelay = consumer?.retry_delay;
			queue = new LocalQueue(
				{
					name: producer.queue,
					maxBatchSize: consumer?.max_batch_size ?? DEFAULT_QUEUE_SETTINGS.maxBatchSize,
					maxBatchTimeoutMs: (consumer?.max_batch_timeout ?? 1) * 1000,
					maxRetries: consumer?.max_retries ?? DEFAULT_QUEUE_SETTINGS.maxRetries,
					retryDelayMs:
						retryDelay !== undefined ? () => retryDelay * 1000 : DEFAULT_QUEUE_SETTINGS.retryDelayMs,
				},
				(batch) =>
					consumer
						? opts.consumeQueue(batch, env)
						: // A producer with no consumer in this Worker: messages are accepted and dropped.
							Promise.resolve(batch.ackAll()),
				(error) => opts.onError(`queue ${producer.queue}`, error),
			);
			queues.set(producer.queue, queue);
		}
		env[producer.binding] = queue.binding;
	}
	for (const binding of wrangler.durable_objects?.bindings ?? []) {
		const cls = opts.workerModule[binding.class_name];
		if (typeof cls !== "function") {
			env[binding.name] = unavailableBinding(binding.name, `Durable Object ${binding.class_name}`);
			continue;
		}
		const namespace = new LocalDurableObjectNamespace(
			binding.class_name,
			cls as DurableObjectClass,
			() => env,
			(error) => opts.onError(`durable object ${binding.class_name}`, error),
		);
		namespaces.push(namespace);
		env[binding.name] = namespace;
	}
	for (const limiter of wrangler.ratelimits ?? []) {
		// Local mode has one user on one machine: never limited.
		env[limiter.name] = { limit: async () => ({ success: true }) };
	}
	if (wrangler.ai) env[wrangler.ai.binding] = unavailableBinding(wrangler.ai.binding, "Workers AI");
	for (const index of wrangler.vectorize ?? [])
		env[index.binding] = unavailableBinding(index.binding, "Vectorize");
	for (const kv of wrangler.kv_namespaces ?? [])
		env[kv.binding] = unavailableBinding(kv.binding, "Workers KV");
	for (const svc of wrangler.services ?? [])
		env[svc.binding] = unavailableBinding(svc.binding, "A service binding");

	return {
		env,
		queues,
		namespaces,
		close() {
			for (const queue of queues.values()) queue.close();
			for (const namespace of namespaces) namespace.close();
		},
	};
}

// ---------------------------------------------------------------------------
// Cron triggers

/** Five-field cron (minute hour day-of-month month day-of-week): `*`, `*\/n`, `a-b`, `a,b`. */
export function cronMatches(expression: string, at: Date): boolean {
	const fields = expression.trim().split(/\s+/);
	if (fields.length !== 5) return false;
	const values = [
		at.getUTCMinutes(),
		at.getUTCHours(),
		at.getUTCDate(),
		at.getUTCMonth() + 1,
		at.getUTCDay(),
	];
	return fields.every((field, i) => fieldMatches(field, values[i] as number));
}

function fieldMatches(field: string, value: number): boolean {
	return field.split(",").some((part) => {
		const [range = "*", stepRaw] = part.split("/");
		const step = stepRaw === undefined ? 1 : Number(stepRaw);
		if (!Number.isInteger(step) || step < 1) return false;
		let lo: number;
		let hi: number;
		if (range === "*") {
			lo = 0;
			hi = 59;
		} else if (range.includes("-")) {
			[lo, hi] = range.split("-").map(Number) as [number, number];
		} else {
			lo = Number(range);
			hi = stepRaw === undefined ? lo : 59;
		}
		if (!Number.isFinite(lo) || !Number.isFinite(hi)) return false;
		return value >= lo && value <= hi && (value - lo) % step === 0;
	});
}

/** Fires `run(cron)` for each matching expression at the start of every UTC minute. */
export function startCron(
	crons: readonly string[],
	run: (cron: string, scheduledTime: number) => void,
): () => void {
	let timer: ReturnType<typeof setTimeout> | null = null;
	const tick = () => {
		const now = new Date();
		now.setUTCSeconds(0, 0);
		for (const cron of crons) if (cronMatches(cron, now)) run(cron, now.getTime());
		schedule();
	};
	const schedule = () => {
		const ms = 60_000 - (Date.now() % 60_000) + 50;
		timer = setTimeout(tick, ms);
		timer.unref?.();
	};
	if (crons.length) schedule();
	return () => {
		if (timer) clearTimeout(timer);
	};
}
