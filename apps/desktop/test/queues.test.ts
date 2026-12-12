import { describe, expect, it } from "vitest";
import { LocalQueue, type MessageBatch } from "../src/host/queues.ts";

const settings = (over: Partial<ConstructorParameters<typeof LocalQueue>[0]> = {}) => ({
	name: "q",
	maxBatchSize: 3,
	maxBatchTimeoutMs: 20,
	maxRetries: 2,
	retryDelayMs: () => 5,
	...over,
});

describe("LocalQueue", () => {
	it("batches up to max_batch_size and clones bodies at send", async () => {
		const batches: unknown[][] = [];
		const q = new LocalQueue(settings(), async (b) => {
			batches.push(b.messages.map((m) => m.body));
		});
		const body = { n: 1 };
		await q.binding.send(body);
		body.n = 99;
		await q.binding.sendBatch([{ body: 2 }, { body: 3 }, { body: 4 }]);
		await q.whenIdle();
		expect(batches.flat()).toEqual([{ n: 1 }, 2, 3, 4]);
		expect(Math.max(...batches.map((b) => b.length))).toBeLessThanOrEqual(3);
		await expect(q.binding.send(() => 1)).rejects.toThrow();
		q.close();
	});

	it("retries a thrown batch, then dead-letters after max_retries", async () => {
		const attempts: number[] = [];
		const q = new LocalQueue(settings(), async (b) => {
			attempts.push(b.messages[0]?.attempts ?? 0);
			throw new Error("boom");
		});
		await q.binding.send("x");
		await q.whenIdle();
		expect(attempts).toEqual([1, 2, 3]);
		expect(q.deadLetters).toMatchObject([{ body: "x", attempts: 3, error: "boom" }]);
		q.close();
	});

	it("honours per-message ack and retry with delay", async () => {
		const seen: string[] = [];
		const q = new LocalQueue(settings({ maxBatchSize: 10 }), async (b: MessageBatch) => {
			for (const m of b.messages) {
				seen.push(`${m.body}@${m.attempts}`);
				if (m.body === "again" && m.attempts === 1) m.retry({ delaySeconds: 0.01 });
				else m.ack();
			}
		});
		await q.binding.sendBatch([{ body: "once" }, { body: "again" }]);
		await q.whenIdle();
		expect(seen).toEqual(["once@1", "again@1", "again@2"]);
		expect(q.deadLetters).toEqual([]);
		q.close();
	});

	it("delays delivery with delaySeconds", async () => {
		const at: number[] = [];
		const q = new LocalQueue(settings({ maxBatchTimeoutMs: 0 }), async () => {
			at.push(Date.now());
		});
		const sent = Date.now();
		await q.binding.send("later", { delaySeconds: 0.15 });
		await q.whenIdle();
		expect((at[0] ?? 0) - sent).toBeGreaterThanOrEqual(140);
		q.close();
	});
});
