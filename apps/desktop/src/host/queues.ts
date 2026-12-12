// Cloudflare Queues shim: an in-process queue per wrangler `queues` entry,
// delivering batches to the Worker's own `queue()` handler with the configured
// batch size and timeout, per-message ack/retry, retries with backoff and a
// dead-letter list once `max_retries` is spent. In memory: messages still
// queued when the app quits are lost (local webhook deliveries and URL imports
// are the only producers).

export type QueueSettings = {
	name: string;
	maxBatchSize: number;
	maxBatchTimeoutMs: number;
	maxRetries: number;
	/** Delay before a retried message is redelivered, unless retry() names one. */
	retryDelayMs(attempt: number): number;
};

export type QueueMessage<Body = unknown> = {
	readonly id: string;
	readonly timestamp: Date;
	readonly body: Body;
	readonly attempts: number;
	ack(): void;
	retry(options?: { delaySeconds?: number }): void;
};

export type MessageBatch<Body = unknown> = {
	readonly queue: string;
	readonly messages: readonly QueueMessage<Body>[];
	ackAll(): void;
	retryAll(options?: { delaySeconds?: number }): void;
};

export type QueueConsumer = (batch: MessageBatch) => Promise<void>;

type Pending = { id: string; body: unknown; timestamp: Date; attempts: number; availableAt: number };

export const DEFAULT_QUEUE_SETTINGS: Omit<QueueSettings, "name"> = {
	maxBatchSize: 10,
	maxBatchTimeoutMs: 1000,
	maxRetries: 3,
	retryDelayMs: (attempt) => Math.min(60_000, 500 * 2 ** (attempt - 1)),
};

export class LocalQueue {
	private readonly pending: Pending[] = [];
	readonly deadLetters: { id: string; body: unknown; attempts: number; error: string | null }[] = [];
	private timer: ReturnType<typeof setTimeout> | null = null;
	private running = false;
	private closed = false;
	private seq = 0;
	private idleWaiters: (() => void)[] = [];

	constructor(
		readonly settings: QueueSettings,
		private readonly consume: QueueConsumer,
		private readonly onError: (error: unknown) => void = () => undefined,
	) {}

	/** The producer binding (env.<QUEUE>): send and sendBatch. */
	readonly binding = {
		send: async (body: unknown, options?: { delaySeconds?: number; contentType?: string }) => {
			this.enqueue(body, options?.delaySeconds ?? 0);
		},
		sendBatch: async (
			messages: Iterable<{ body: unknown; delaySeconds?: number }>,
			options?: { delaySeconds?: number },
		) => {
			for (const m of messages) this.enqueue(m.body, m.delaySeconds ?? options?.delaySeconds ?? 0);
		},
	};

	get size(): number {
		return this.pending.length;
	}

	private enqueue(body: unknown, delaySeconds: number): void {
		if (this.closed) throw new Error(`queue ${this.settings.name} is closed`);
		// Queues serialise bodies (structured clone); a body that can't be cloned fails at send time.
		const copy = structuredClone(body);
		this.pending.push({
			id: `local-${Date.now().toString(36)}-${(this.seq++).toString(36)}`,
			body: copy,
			timestamp: new Date(),
			attempts: 0,
			availableAt: Date.now() + Math.max(0, delaySeconds) * 1000,
		});
		this.schedule();
	}

	private schedule(): void {
		if (this.closed || this.running || this.timer) return;
		const now = Date.now();
		const ready = this.pending.filter((p) => p.availableAt <= now);
		if (ready.length === 0) {
			const next = Math.min(...this.pending.map((p) => p.availableAt));
			if (Number.isFinite(next)) this.timer = setTimeout(() => this.fire(), Math.max(0, next - now));
			else this.notifyIdle();
			return;
		}
		// A full batch goes at once; a partial one waits for the batch timeout.
		const wait = ready.length >= this.settings.maxBatchSize ? 0 : this.settings.maxBatchTimeoutMs;
		this.timer = setTimeout(() => this.fire(), wait);
	}

	private fire(): void {
		this.timer = null;
		void this.deliver();
	}

	private async deliver(): Promise<void> {
		if (this.running || this.closed) return;
		const now = Date.now();
		const batch = this.pending.filter((p) => p.availableAt <= now).slice(0, this.settings.maxBatchSize);
		if (batch.length === 0) {
			this.schedule();
			return;
		}
		for (const item of batch) this.pending.splice(this.pending.indexOf(item), 1);
		this.running = true;
		const outcome = new Map<string, { retryDelayMs: number | null } | "ack">();
		const messages = batch.map<QueueMessage>((item) => ({
			id: item.id,
			timestamp: item.timestamp,
			body: item.body,
			attempts: item.attempts + 1,
			ack: () => {
				outcome.set(item.id, "ack");
			},
			retry: (options) => {
				outcome.set(item.id, {
					retryDelayMs: options?.delaySeconds !== undefined ? options.delaySeconds * 1000 : null,
				});
			},
		}));
		let failure: unknown = null;
		try {
			await this.consume({
				queue: this.settings.name,
				messages,
				ackAll: () => {
					for (const m of messages) m.ack();
				},
				retryAll: (options) => {
					for (const m of messages) m.retry(options);
				},
			});
		} catch (error) {
			failure = error;
			this.onError(error);
		}
		for (const item of batch) {
			const result = outcome.get(item.id);
			// Without an explicit ack or retry, success acks and a thrown handler retries.
			const retry = result === undefined ? failure !== null : result !== "ack";
			if (!retry) continue;
			const attempts = item.attempts + 1;
			if (attempts > this.settings.maxRetries) {
				this.deadLetters.push({
					id: item.id,
					body: item.body,
					attempts,
					error: failure instanceof Error ? failure.message : failure ? String(failure) : null,
				});
				continue;
			}
			const explicit = typeof result === "object" ? result.retryDelayMs : null;
			this.pending.push({
				...item,
				attempts,
				availableAt: Date.now() + (explicit ?? this.settings.retryDelayMs(attempts)),
			});
		}
		this.running = false;
		this.schedule();
	}

	private notifyIdle(): void {
		if (this.pending.length > 0 || this.running) return;
		const waiters = this.idleWaiters.splice(0);
		for (const resolve of waiters) resolve();
	}

	/** Resolves when nothing is queued or in flight (tests). */
	whenIdle(): Promise<void> {
		if (this.pending.length === 0 && !this.running) return Promise.resolve();
		return new Promise((resolve) => this.idleWaiters.push(resolve));
	}

	close(): void {
		this.closed = true;
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		this.notifyIdle();
	}
}
