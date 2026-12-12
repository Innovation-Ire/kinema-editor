// shared/timecode.ts: the one timecode grammar (every form and every
// rejection), the display and API formats, and round trips between them.
import { describe, expect, it } from "vitest";
import {
	formatDuration,
	formatFullTimecode,
	formatTimecode,
	needsFrameRate,
	parseTimecode,
	spokenTimecode,
	TIMECODE_PATTERN,
	type TimecodeError,
	timecodeParts,
	timecodeProblem,
} from "#shared/timecode.ts";

describe("parseTimecode: accepted forms", () => {
	const cases: [input: string, frameRate: number | null, seconds: number][] = [
		// seconds
		["83", null, 83],
		["83.5", null, 83.5],
		[" 0 ", null, 0],
		["1.23456", null, 1.235],
		// m:ss(.sss), minutes past 59
		["1:23", null, 83],
		["1:5", null, 65],
		["01:23.25", null, 83.25],
		["75:00", null, 4500],
		// mm:ss:ff (frames at the frame rate), ";" read like ":"
		["1:23:12", 25, 83.48],
		["01:00:00", 24, 60],
		["0:01:00", 24, 1],
		["0:00:15", 29.97, 0.501],
		["0:00;15", 30, 0.5],
		["0:00:23", 23.976, 0.96],
		// hh:mm:ss:ff
		["1:02:03:12", 24, 3723.5],
		["01:00:00;00", 29.97, 3600],
		// hh:mm:ss.mmm, no frame rate needed
		["00:00:45.500", null, 45.5],
		["1:02:03.25", null, 3723.25],
		["00:01:23.500", 25, 83.5],
	];
	it.each(cases)("%s at %s fps is %s s", (input, frameRate, seconds) => {
		expect(parseTimecode(input, frameRate)).toEqual({ ok: true, seconds });
		expect(TIMECODE_PATTERN.test(input.trim())).toBe(true);
	});

	it("knows which forms count frames", () => {
		expect(["1:23:12", "1:02:03:12", "0:00;15"].map(needsFrameRate)).toEqual([true, true, true]);
		expect(["83.5", "1:23", "00:00:45.500"].map(needsFrameRate)).toEqual([false, false, false]);
	});
});

describe("parseTimecode: rejections", () => {
	const cases: [input: string, frameRate: number | null, error: TimecodeError, reason: string][] = [
		["", 25, "malformed", "can't read the time"],
		["abc", 25, "malformed", "can't read the time"],
		["-5", 25, "malformed", "can't read the time"],
		["1:2:3", 25, "malformed", "can't read the time"],
		["1:2:3:4:5", 25, "malformed", "can't read the time"],
		["1m30s", 25, "malformed", "can't read the time"],
		["1::2", 25, "malformed", "can't read the time"],
		["1:23.5:12", 25, "malformed", "can't read the time"],
		["1:75", null, "out_of_range", "seconds must be under 60"],
		["0:61:00.5", null, "out_of_range", "minutes and seconds must be under 60"],
		["0:00:60.5", null, "out_of_range", "minutes and seconds must be under 60"],
		["1:23:12", null, "frame_rate_unknown", "frame rate is not known"],
		["1:23:12", 0, "frame_rate_unknown", "frame rate is not known"],
		["1:02:03:12", null, "frame_rate_unknown", "frame rate is not known"],
		["1:60:12", 25, "out_of_range", "seconds must be under 60"],
		["1:60:03:12", 24, "out_of_range", "minutes must be under 60"],
		["0:00:25", 25, "out_of_range", "past the last frame"],
		["0:00:24", 23.976, "out_of_range", "past the last frame"],
		["9".repeat(400), null, "out_of_range", "too large"],
	];
	it.each(cases)("%s at %s fps: %s", (input, frameRate, error, reason) => {
		const result = parseTimecode(input, frameRate);
		expect(result).toMatchObject({ ok: false, error });
		expect(result.ok ? "" : result.reason).toContain(reason);
		expect(timecodeProblem(error)).toBeTruthy();
	});

	it("doesn't match malformed input in the schema pattern", () => {
		for (const bad of ["", "abc", "-5", "1:2:3", "1m30s", "1::2"])
			expect(TIMECODE_PATTERN.test(bad)).toBe(false);
	});
});

describe("display timecodes", () => {
	const cases: [seconds: number, frameRate: number | null, withHours: boolean, text: string][] = [
		[0, 24, false, "00:00:00"],
		[83.5, 24, false, "01:23:12"],
		[83.5, 24, true, "00:01:23:12"],
		[3723.5, 24, false, "01:02:03:12"],
		[5, 23.976, false, "00:05:00"],
		[1 / 30, null, false, "00:00:01"],
		[-1, 25, false, "00:00:00"],
		[Number.NaN, 25, false, "00:00:00"],
	];
	it.each(cases)("%s s at %s fps (hours %s) shows %s", (seconds, frameRate, withHours, text) => {
		expect(formatTimecode(seconds, frameRate, withHours)).toBe(text);
		const parts = timecodeParts(seconds, frameRate, withHours);
		expect(`${parts.clock}:${parts.frames}`).toBe(text);
	});

	it("reads back every frame it shows", () => {
		for (const fps of [23.976, 24, 25, 29.97, 30, 50, 59.94, 60, 120]) {
			for (const frame of [0, 1, 2, 7, 11, 23, 37, 1801, 43_201, 86_399]) {
				const seconds = frame / fps;
				for (const withHours of [false, true]) {
					const shown = formatTimecode(seconds, fps, withHours);
					const read = parseTimecode(shown, fps);
					expect(read.ok, `${shown} at ${fps}`).toBe(true);
					if (read.ok) expect(formatTimecode(read.seconds, fps, withHours), `${shown} at ${fps}`).toBe(shown);
				}
			}
		}
	});

	it("speaks a timecode", () => {
		expect(spokenTimecode(72.5, 24)).toBe("1 minute 12 seconds, frame 12");
		expect(spokenTimecode(3601, 25)).toBe("1 hour 1 second, frame 0");
	});
});

describe("API timecodes", () => {
	const cases: [seconds: number, frameRate: number | null, text: string][] = [
		[0, null, "00:00:00.000"],
		[62.5, null, "00:01:02.500"],
		[3723.004, null, "01:02:03.004"],
		[1.9996, null, "00:00:02.000"],
		[83.5, 24, "00:01:23:12"],
		[3723.5, 23.976, "01:02:03:11"],
		[-3, 25, "00:00:00:00"],
	];
	it.each(cases)("%s s at %s fps is %s", (seconds, frameRate, text) => {
		expect(formatFullTimecode(seconds, frameRate)).toBe(text);
	});

	it("reads back what it writes", () => {
		for (const seconds of [0, 0.5, 62.5, 3723.004]) {
			expect(parseTimecode(formatFullTimecode(seconds, null))).toEqual({ ok: true, seconds });
		}
		for (const fps of [24, 25, 30]) {
			for (const frame of [0, 1, 13, 1801]) {
				const text = formatFullTimecode(frame / fps, fps);
				const read = parseTimecode(text, fps);
				expect(read.ok && formatFullTimecode(read.seconds, fps)).toBe(text);
			}
		}
	});
});

describe("formatDuration", () => {
	const cases: [seconds: number | null, text: string | null][] = [
		[null, null],
		[0, "0:00"],
		[59.9, "0:59"],
		[75.4, "1:15"],
		[3725, "1:02:05"],
		[-4, "0:00"],
	];
	it.each(cases)("%s s is %s", (seconds, text) => {
		expect(formatDuration(seconds)).toBe(text);
	});
});
