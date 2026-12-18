import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createMaintenance } from "./maintenance.ts";

test("maintenance waits for work, never overlaps, and drains before shutdown", async () => {
	let calls = 0;
	let release = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const maintenance = createMaintenance(
		async () => {
			calls++;
			await gate;
		},
		(error) => assert.fail(String(error)),
		1,
	);
	maintenance.start();
	assert.throws(() => maintenance.start(), /already started/);
	await delay(10);
	assert.equal(calls, 1);
	let stopped = false;
	const closing = maintenance.stop().then(() => {
		stopped = true;
	});
	await delay(5);
	assert.equal(stopped, false);
	release();
	await closing;
	await delay(5);
	assert.equal(calls, 1);
});

test("maintenance reports failures and retries until stopped", async () => {
	let calls = 0;
	const errors: unknown[] = [];
	let completed = () => {};
	const done = new Promise<void>((resolve) => {
		completed = resolve;
	});
	const maintenance = createMaintenance(
		async () => {
			if (++calls === 1) throw new Error("temporary failure");
			completed();
		},
		(error) => {
			errors.push(error);
		},
		1,
	);
	maintenance.start();
	await Promise.race([done, delay(1000).then(() => assert.fail("maintenance did not retry"))]);
	await maintenance.stop();
	assert.equal(errors.length, 1);
	assert.equal(calls, 2);
});
