import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { FRAME_CONCURRENCY, inspectFrames } from "./frames.ts";

test("frame inspection deduplicates work, bounds concurrency and preserves requested order", async () => {
	const calls: number[] = [];
	let active = 0;
	let peak = 0;
	const result = await inspectFrames(
		[3, 1, 3, 2],
		async (frame) => {
			calls.push(frame);
			peak = Math.max(peak, ++active);
			await setTimeout(frame === 3 ? 10 : 1);
			active--;
			return { frame };
		},
		new AbortController().signal,
	);
	assert.deepEqual(calls, [3, 1, 2]);
	assert.deepEqual(
		result.map((r) => r.frame),
		[3, 1, 3, 2],
	);
	assert.equal(peak, FRAME_CONCURRENCY);
});

test("failed inspection drains active work and stops queued reads", async () => {
	const calls: number[] = [];
	let active = 0;
	await assert.rejects(
		inspectFrames(
			[0, 1, 2, 3],
			async (frame) => {
				calls.push(frame);
				active++;
				await setTimeout(frame === 0 ? 1 : 10);
				active--;
				if (frame === 0) throw new Error("broken scene");
				return frame;
			},
			new AbortController().signal,
		),
		/broken scene/,
	);
	assert.deepEqual(calls, [0, 1]);
	assert.equal(active, 0);
});

test("cancelled inspection starts no work and stops scheduling after cancellation", async () => {
	const controller = new AbortController();
	const calls: number[] = [];
	await assert.rejects(
		inspectFrames(
			[0, 1, 2],
			async (frame) => {
				calls.push(frame);
				controller.abort();
				return frame;
			},
			controller.signal,
		),
		{ name: "AbortError" },
	);
	assert.deepEqual(calls, [0]);
	await assert.rejects(
		inspectFrames(
			[4],
			async () => {
				throw new Error("must not run");
			},
			controller.signal,
		),
		{ name: "AbortError" },
	);
});
