import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { setTimeout } from "node:timers/promises";
import { inspectFrames } from "../../apps/host/src/agent/frames.ts";

// Controlled I/O fixture, not model inference, network, GPU or live end-to-end latency.
const signal = new AbortController().signal;
const cases = {
	overview: Array.from({ length: 32 }, (_, frame) => frame),
	preview: Array.from({ length: 12 }, (_, frame) => frame),
	repeatedPreview: [0, 12, 24, 0, 12, 24, 0, 12, 24, 0, 12, 24],
};
for (const [name, frames] of Object.entries(cases)) {
	const timings: Record<string, number[]> = { sequential: [], bounded: [] };
	const calls: Record<string, number> = {};
	for (let trial = 0; trial < 5; trial++) {
		for (const mode of trial % 2 ? ["bounded", "sequential"] : ["sequential", "bounded"]) {
			let count = 0;
			const read = async (frame: number) => {
				count++;
				await setTimeout(20);
				return frame;
			};
			const start = performance.now();
			const result: number[] = [];
			if (mode === "sequential") for (const frame of frames) result.push(await read(frame));
			else result.push(...(await inspectFrames(frames, read, signal)));
			timings[mode]?.push(performance.now() - start);
			assert.deepEqual(result, frames);
			calls[mode] = count;
		}
	}
	const medians = Object.fromEntries(
		Object.entries(timings).map(([mode, values]) => [
			mode,
			Number(values.sort((a, b) => a - b)[2]?.toFixed(1)),
		]),
	);
	process.stdout.write(
		`${JSON.stringify({
			fixture: name,
			trials: 5,
			injectedReadMs: 20,
			medianMs: medians,
			framePortCalls: calls,
			modelTurns: "unchanged; no model called",
		})}\n`,
	);
}
