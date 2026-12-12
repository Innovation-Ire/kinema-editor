import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type LocalJson, readLocalJson, removeLocalJson, writeLocalJson } from "../src/main/local-json.ts";

const file = (over: Partial<LocalJson> = {}): LocalJson => ({
	version: 1,
	url: "http://127.0.0.1:5555",
	port: 5555,
	token: "knm_aaaaaaaaaaaaaaaa_bbbb",
	mcpUrl: "http://127.0.0.1:5555/mcp",
	pid: process.pid,
	instanceId: "inst-1",
	startedAt: new Date(0).toISOString(),
	appVersion: "0.1.0",
	...over,
});

describe("~/.kinema/local.json", () => {
	let dir: string;
	let path: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "kinema-localjson-"));
		path = join(dir, "nested", "local.json");
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("writes mode 0600 in a 0700 directory, atomically, and reads back live", async () => {
		await writeLocalJson(file(), path);
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(statSync(join(dir, "nested")).mode & 0o777).toBe(0o700);
		expect(JSON.parse(readFileSync(path, "utf8")).token).toBe("knm_aaaaaaaaaaaaaaaa_bbbb");
		expect(await readLocalJson(path)).toMatchObject({ state: "live", file: { port: 5555 } });
		await writeLocalJson(file({ port: 6666 }), path);
		expect(await readLocalJson(path)).toMatchObject({ state: "live", file: { port: 6666 } });
	});

	it("detects missing, invalid and stale files", async () => {
		expect(await readLocalJson(path)).toEqual({ state: "missing" });
		await writeLocalJson(file({ pid: 999_999 }), path);
		expect((await readLocalJson(path, () => false)).state).toBe("stale");
		writeFileSync(path, "{nope");
		expect(await readLocalJson(path)).toEqual({ state: "invalid" });
		writeFileSync(path, JSON.stringify({ version: 2 }));
		expect(await readLocalJson(path)).toEqual({ state: "invalid" });
	});

	it("removes the file only for the instance that wrote it", async () => {
		await writeLocalJson(file({ instanceId: "other" }), path);
		expect(await removeLocalJson("inst-1", path)).toBe(false);
		expect(statSync(path).isFile()).toBe(true);
		expect(await removeLocalJson("other", path)).toBe(true);
		expect(await readLocalJson(path)).toEqual({ state: "missing" });
		expect(await removeLocalJson("other", path)).toBe(false);
	});
});
