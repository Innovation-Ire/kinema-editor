import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeServer } from "../test/fake-server.ts";
import { downloadResumable, parseContentRange, partialPath } from "./download.ts";

describe("downloadResumable", () => {
	const fake = fakeServer();
	const bytes = new Uint8Array(1000).map((_, i) => (i * 13) % 256);
	afterAll(() => fake.server.stop(true));
	let dir: string;
	beforeEach(() => {
		fake.reset();
		fake.db.files.set("C0040.MP4", bytes);
		fake.db.rangeSupport = true;
		dir = mkdtempSync(join(tmpdir(), "kinema-dl-"));
	});
	const url = async () => `${fake.origin}/dl/C0040.MP4`;
	const ranges = () =>
		fake.requests.filter((r) => r.path.startsWith("/dl/")).map((r) => r.headers.get("range"));

	test("a fresh download goes through a .part file", async () => {
		const path = join(dir, "C0040.MP4");
		const progress: number[] = [];
		const result = await downloadResumable({ url, path, onProgress: (p) => progress.push(p.bytes) });
		expect(result).toEqual({ path, bytes: 1000, resumedFromBytes: 0 });
		expect(new Uint8Array(readFileSync(path))).toEqual(bytes);
		expect(existsSync(partialPath(path))).toBe(false);
		expect(ranges()).toEqual([null]);
		expect(progress.at(-1)).toBe(1000);
	});

	test("resumes from the end of the partial file with a Range request", async () => {
		const path = join(dir, "C0040.MP4");
		writeFileSync(partialPath(path), bytes.slice(0, 300));
		const result = await downloadResumable({ url, path });
		expect(result.resumedFromBytes).toBe(300);
		expect(ranges()).toEqual(["bytes=300-"]);
		expect(new Uint8Array(readFileSync(path))).toEqual(bytes);
	});

	test("starts over when storage ignores Range and sends the whole file", async () => {
		fake.db.rangeSupport = false;
		const path = join(dir, "C0040.MP4");
		writeFileSync(partialPath(path), bytes.slice(0, 300));
		await downloadResumable({ url, path });
		expect(new Uint8Array(readFileSync(path))).toEqual(bytes);
	});

	test("a partial file that is already whole is just renamed (416)", async () => {
		const path = join(dir, "C0040.MP4");
		writeFileSync(partialPath(path), bytes);
		const result = await downloadResumable({ url, path });
		expect(result.bytes).toBe(1000);
		expect(new Uint8Array(readFileSync(path))).toEqual(bytes);
	});

	test("an expired signed URL is fetched again", async () => {
		const path = join(dir, "C0040.MP4");
		fake.respondOnce("GET /dl/C0040.MP4", () => new Response("expired", { status: 403 }));
		let signed = 0;
		await downloadResumable({
			url: async () => {
				signed++;
				return url();
			},
			path,
			sleep: async () => {},
		});
		expect(signed).toBe(2);
		expect(new Uint8Array(readFileSync(path))).toEqual(bytes);
	});

	test("Content-Range parsing", () => {
		expect(parseContentRange("bytes 300-999/1000")).toEqual({ start: 300, total: 1000 });
		expect(parseContentRange("bytes */1000")).toEqual({ start: null, total: 1000 });
		expect(parseContentRange("bytes 0-9/*")).toEqual({ start: 0, total: null });
		expect(parseContentRange(null)).toBeNull();
	});
});
