import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseRangeHeader } from "../src/host/http-range.ts";
import { fileRangeStream, parseByteRange } from "../src/shared/byte-range.ts";

describe("parseByteRange", () => {
	it.each([
		// closed
		["bytes=0-9", 100, { start: 0, end: 9 }],
		["bytes=50-500", 100, { start: 50, end: 99 }],
		[" Bytes = 1 - 2 ", 100, { start: 1, end: 2 }],
		// open-ended
		["bytes=90-", 100, { start: 90, end: 99 }],
		["bytes=0-", 1, { start: 0, end: 0 }],
		// suffix
		["bytes=-10", 100, { start: 90, end: 99 }],
		["bytes=-500", 100, { start: 0, end: 99 }],
		// unsatisfiable
		["bytes=100-", 100, "unsatisfiable"],
		["bytes=100-200", 100, "unsatisfiable"],
		["bytes=-0", 100, "unsatisfiable"],
		["bytes=0-", 0, "unsatisfiable"],
		["bytes=-5", 0, "unsatisfiable"],
		// not one well-formed range: serve the whole file
		["bytes=0-1,5-6", 100, null],
		["items=0-1", 100, null],
		["bytes=-", 100, null],
		["bytes=9-3", 100, null],
	] as const)("%s of %i bytes", (header, size, expected) => {
		expect(parseByteRange(header, size)).toEqual(expected);
	});

	it("is null without a header", () => {
		expect(parseByteRange(null, 100)).toBeNull();
	});
});

describe("parseRangeHeader (the local R2)", () => {
	it("gives an R2 range, InvalidRange when unsatisfiable and InvalidArgument when malformed", () => {
		expect(parseRangeHeader("bytes=-10", 100)).toEqual({ offset: 90, length: 10 });
		expect(parseRangeHeader("bytes=90-", 100)).toEqual({ offset: 90, length: 10 });
		expect(() => parseRangeHeader("bytes=100-", 100)).toThrow(
			expect.objectContaining({ code: "InvalidRange" }),
		);
		expect(() => parseRangeHeader("bytes=9-3", 100)).toThrow(
			expect.objectContaining({ code: "InvalidArgument" }),
		);
	});
});

describe("fileRangeStream", () => {
	let dir: string;
	let path: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "kinema-range-"));
		path = join(dir, "data.bin");
		writeFileSync(path, Buffer.from(Array.from({ length: 100 }, (_, i) => i)));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	const read = async (stream: ReadableStream<Uint8Array>) =>
		new Uint8Array(await new Response(stream).arrayBuffer());

	it("reads length bytes from offset", async () => {
		expect([...(await read(fileRangeStream(path, 90, 10)))]).toEqual([
			90, 91, 92, 93, 94, 95, 96, 97, 98, 99,
		]);
		expect((await read(fileRangeStream(path, 0, 0))).length).toBe(0);
	});

	it("errors when the file ends early", async () => {
		await expect(read(fileRangeStream(path, 95, 10))).rejects.toThrow(/ended 5 bytes early/);
	});
});
