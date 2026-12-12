import { describe, expect, test } from "bun:test";
import {
	formatBytes,
	formatCompactDuration,
	formatPercent,
	formatRate,
	plainStatusInterval,
	RateMeter,
} from "./format.ts";

describe("format", () => {
	test("bytes, rates, durations and percentages", () => {
		expect(formatBytes(512)).toBe("512 B");
		expect(formatBytes(148_338_265)).toBe("148.3 MB");
		expect(formatBytes(6_308_972_844)).toBe("6.31 GB");
		expect(formatRate(3_500_000)).toBe("28.0 Mbps");
		expect(formatCompactDuration(59.9)).toBe("1m00s");
		expect(formatCompactDuration(42)).toBe("42s");
		expect(formatCompactDuration(6.5 * 3600)).toBe("6h30m");
		expect(formatCompactDuration(Number.POSITIVE_INFINITY)).toBe("--");
		expect(formatPercent(0.4567)).toBe("45.7%");
		expect(formatPercent(1.2)).toBe("100.0%");
	});
});

describe("RateMeter", () => {
	test("measures over a sliding window and estimates time left", () => {
		let now = 0;
		const meter = new RateMeter(10_000, () => now);
		expect(meter.rate()).toBe(0);
		expect(meter.eta(100)).toBe(Number.POSITIVE_INFINITY);
		now = 1000;
		meter.add(1000);
		expect(meter.rate()).toBe(1000);
		now = 2000;
		meter.add(1000);
		expect(meter.rate()).toBe(1000);
		expect(meter.eta(5000)).toBe(5);
		// A much faster stretch later; the window forgets the old samples.
		for (let i = 0; i < 20; i++) {
			now += 1000;
			meter.add(10_000);
		}
		expect(meter.rate()).toBeCloseTo(10_000, -1);
	});
});

describe("plainStatusInterval", () => {
	test("defaults to 10 s and honours KINEMA_PROGRESS_INTERVAL_MS (100 ms floor)", () => {
		expect(plainStatusInterval({})).toBe(10_000);
		expect(plainStatusInterval({ KINEMA_PROGRESS_INTERVAL_MS: "250" })).toBe(250);
		expect(plainStatusInterval({ KINEMA_PROGRESS_INTERVAL_MS: "5" })).toBe(100);
		expect(plainStatusInterval({ KINEMA_PROGRESS_INTERVAL_MS: "nope" })).toBe(10_000);
	});
});
