import { describe, expect, test } from "bun:test";
import { needsFrameRate } from "#shared/timecode.ts";
import { UsageError } from "./errors.ts";
import { formatClock, parseTimeArg } from "./timecode.ts";

describe("parseTimeArg", () => {
	test("seconds", () => {
		expect(parseTimeArg("83")).toBe(83);
		expect(parseTimeArg("83.5")).toBe(83.5);
		expect(parseTimeArg(" 0 ")).toBe(0);
	});

	test("mm:ss, with fractions and minutes past an hour", () => {
		expect(parseTimeArg("1:23")).toBe(83);
		expect(parseTimeArg("01:23.25")).toBe(83.25);
		expect(parseTimeArg("75:00")).toBe(4500);
		expect(() => parseTimeArg("1:75")).toThrow("under 60");
	});

	test("mm:ss:ff counts frames at the video's frame rate", () => {
		expect(parseTimeArg("1:23:12", 25)).toBe(83.48);
		expect(parseTimeArg("0:01:00", 24)).toBe(1);
		expect(parseTimeArg("0:00:15", 29.97)).toBe(0.501);
		expect(parseTimeArg("0:00;15", 30)).toBe(0.5); // drop-frame separator
		expect(() => parseTimeArg("0:00:25", 25)).toThrow("past the last frame");
	});

	test("hh:mm:ss.mmm needs no frame rate", () => {
		expect(parseTimeArg("00:00:45.500")).toBe(45.5);
		expect(parseTimeArg("1:02:03.25")).toBe(3723.25);
		expect(needsFrameRate("00:00:45.500")).toBe(false);
		expect(() => parseTimeArg("0:61:00.5")).toThrow("under 60");
	});

	test("hh:mm:ss:ff", () => {
		expect(parseTimeArg("1:02:03:12", 24)).toBe(3723.5);
		expect(() => parseTimeArg("1:60:03:12", 24)).toThrow("minutes must be under 60");
	});

	test("frames without a frame rate, and garbage, are usage errors", () => {
		expect(needsFrameRate("1:23:12")).toBe(true);
		expect(needsFrameRate("1:23")).toBe(false);
		expect(() => parseTimeArg("1:23:12")).toThrow(UsageError);
		expect(() => parseTimeArg("1:23:12", null)).toThrow("frame rate");
		for (const bad of ["", "abc", "-5", "1:2:3:4:5", "1m30s", "1::2"]) {
			expect(() => parseTimeArg(bad, 25)).toThrow(UsageError);
		}
	});
});

describe("formatting times", () => {
	test("clock", () => {
		expect(formatClock(83.5)).toBe("1:23.50");
		expect(formatClock(59.999)).toBe("0:59.99");
		expect(formatClock(3723.5)).toBe("1:02:03.50");
	});
});
