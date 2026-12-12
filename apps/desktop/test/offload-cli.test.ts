import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	createCliRunner,
	parseProgressLine,
	UploadFailure,
	uploadArgs,
} from "../src/main/offload/cli-upload.ts";
import { parseCliJson } from "../src/main/publish.ts";
import { tempDir } from "./offload-fixtures.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A stand-in `kinema` binary: logs its arguments, prints what the case asks for. */
function fakeCli(script: string): { bin: string; argsLog: string } {
	const dir = tempDir();
	dirs.push(dir);
	const bin = join(dir, "kinema");
	const argsLog = join(dir, "args.log");
	writeFileSync(bin, `#!/bin/sh\necho "$@" >> "${argsLog}"\n${script}\n`);
	chmodSync(bin, 0o755);
	return { bin, argsLog };
}

describe("kinema CLI uploads", () => {
	it("builds the upload command for the cloud server", () => {
		expect(
			uploadArgs({ path: "/d/C0001.MP4", folderId: "fld_1", server: "https://kinema-api.example.com" }),
		).toEqual([
			"upload",
			"/d/C0001.MP4",
			"--kind",
			"raw",
			"--project",
			"fld_1",
			"--server",
			"https://kinema-api.example.com",
			"--json",
		]);
		expect(() => uploadArgs({ path: "/x", folderId: "../x", server: "s" })).toThrow(UploadFailure);
	});

	it("reads progress lines and pretty JSON", () => {
		expect(parseProgressLine("proxy  C0001.MP4  making review copy  45.0%  2.1x  ETA 1m")).toEqual({
			stage: "proxy",
			fraction: 0.45,
		});
		expect(parseProgressLine("source C0001.MP4  12/700 parts  3.4%  1.2 GB / 6 GB")).toEqual({
			stage: "source",
			fraction: 0.034,
		});
		expect(parseProgressLine("camera C0001.MP4  TC 00:10:00:00")).toBeNull();
		expect(parseCliJson('{\n  "uploads": [\n    { "videoId": "v1" }\n  ]\n}\n')).toEqual({
			uploads: [{ videoId: "v1" }],
		});
		expect(parseCliJson('noise\n{\n  "a": 1\n}')).toEqual({ a: 1 });
		expect(parseCliJson("")).toBeNull();
	});

	it("runs `kinema upload` and returns the cloud video", async () => {
		const { bin, argsLog } = fakeCli(
			`echo "source C0001.MP4  1/2 parts  50.0%" >&2\nprintf '{\\n  "uploads": [{ "videoId": "vid_9", "done": true }]\\n}\\n'`,
		);
		const runner = createCliRunner(() => bin);
		const seen: unknown[] = [];
		const out = await runner.upload(
			{ path: "/d/C0001.MP4", folderId: "fld_1", server: "https://k" },
			(p) => seen.push(p),
			new AbortController().signal,
		);
		expect(out).toEqual({ videoId: "vid_9" });
		expect(seen).toEqual([{ stage: "source", fraction: 0.5 }]);
		expect(readFileSync(argsLog, "utf8")).toContain(
			"upload /d/C0001.MP4 --kind raw --project fld_1 --server https://k --json",
		);
	});

	it("classifies failures: not signed in blocks, others retry", async () => {
		const signedOut = fakeCli(
			`printf '{"error":{"code":"not_signed_in","message":"not signed in: no API key"}}\\n'; exit 3`,
		);
		const err = (await createCliRunner(() => signedOut.bin)
			.upload({ path: "/d/a.MP4", folderId: "f", server: "s" }, () => undefined, new AbortController().signal)
			.catch((e) => e)) as UploadFailure;
		expect(err.kind).toBe("blocked");

		const flaky = fakeCli(`echo "error: HTTP 502" >&2; exit 1`);
		const err2 = (await createCliRunner(() => flaky.bin)
			.upload({ path: "/d/a.MP4", folderId: "f", server: "s" }, () => undefined, new AbortController().signal)
			.catch((e) => e)) as UploadFailure;
		expect(err2.kind).toBe("retry");

		const missing = (await createCliRunner(() => null)
			.upload({ path: "/d/a.MP4", folderId: "f", server: "s" }, () => undefined, new AbortController().signal)
			.catch((e) => e)) as UploadFailure;
		expect(missing.kind).toBe("blocked");
	});

	it("looks clips up by SHA-256 when the server can, and says so when it can't", async () => {
		const a = "a".repeat(64);
		const b = "b".repeat(64);
		const c = "c".repeat(64);
		// GET /files answers files.lookup's shape: FileMatch rows, sorted, paged.
		const match = (sha256: string, videoId: string, status: string) =>
			`{ "sha256": "${sha256}", "videoId": "${videoId}", "folderId": "fld_1", "role": "source", "status": "${status}" }`;
		const found = fakeCli(
			[
				'case "$*" in',
				`  *cursor=page2*) printf '{\\n  "data": [${match(c, "vid_c", "ready")}],\\n  "nextCursor": null\\n}\\n' ;;`,
				`  *) printf '{\\n  "data": [${match(a, "vid_a", "ready")}, ${match(a, "vid_a2", "ready")}, ${match(b, "vid_b", "uploading")}],\\n  "nextCursor": "page2"\\n}\\n' ;;`,
				"esac",
			].join("\n"),
		);
		const map = await createCliRunner(() => found.bin).lookup("https://k", [
			a,
			b.toUpperCase(),
			c,
			"not-a-hash",
		]);
		// b is still uploading on the server: it holds no bytes, so it uploads again.
		expect(map).toEqual(
			new Map([
				[a, "vid_a"],
				[c, "vid_c"],
			]),
		);
		const calls = readFileSync(found.argsLog, "utf8").trim().split("\n");
		expect(calls).toEqual([
			`api GET /files?role=source&sha256=${a},${b},${c}&limit=200 --server https://k --json`,
			`api GET /files?role=source&sha256=${a},${b},${c}&limit=200&cursor=page2 --server https://k --json`,
		]);

		// 50 hashes per call, the API's limit.
		const many = Array.from({ length: 51 }, (_, i) => i.toString(16).padStart(64, "0"));
		const empty = fakeCli(`printf '{ "data": [], "nextCursor": null }\\n'`);
		expect(await createCliRunner(() => empty.bin).lookup("https://k", many)).toEqual(new Map());
		const batches = readFileSync(empty.argsLog, "utf8").trim().split("\n");
		expect(batches.map((line) => /sha256=([^&]*)/.exec(line)?.[1]?.split(",").length)).toEqual([50, 1]);

		// An older API has no such route: 404 → null (every clip uploads).
		const old = fakeCli(`printf '{"error":{"code":"not_found","message":"Not found"}}\\n'`);
		expect(await createCliRunner(() => old.bin).lookup("https://k", [a])).toBeNull();
	});
});
