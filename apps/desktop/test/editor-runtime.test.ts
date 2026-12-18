import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	approvedMediaRoots,
	checkEditorRuntime,
	editorRuntimePaths,
	freeLoopbackPort,
} from "../src/main/editor-runtime.ts";
import { editorServerOrigin } from "../src/shared/editor-shell.ts";

const temporary: string[] = [];
afterEach(async () => {
	await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("editor host boundaries", () => {
	it("accepts only HTTPS origins on the join path", () => {
		expect(editorServerOrigin(" https://edit.example.com:443/ ")).toBe("https://edit.example.com");
		for (const value of [
			"http://127.0.0.1",
			"file:///tmp/a",
			"https://user:password@example.com",
			"https://example.com/project",
			"https://example.com?token=a",
			"https://example.com/#fragment",
			null,
		])
			expect(() => editorServerOrigin(value)).toThrow();
	});
	it("uses explicit or bundled binaries, never PATH", () => {
		const paths = editorRuntimePaths("/bundle", { PATH: "/untrusted" });
		expect(paths.postgres).toBe("/bundle/tools/postgres/bin/postgres");
		expect(paths.entry).toBe("/bundle/host/main.mjs");
		expect(editorRuntimePaths("/bundle", { KINEMA_FFMPEG: "/owner/ffmpeg" }).ffmpeg).toBe("/owner/ffmpeg");
		expect(() => editorRuntimePaths("/bundle", { KINEMA_FFMPEG: "ffmpeg" })).toThrow("absolute");
	});
	it("reports missing bundle capabilities", async () => {
		await expect(checkEditorRuntime(editorRuntimePaths("/missing-kinema-fixture", {}))).rejects.toThrow(
			"Missing postgres",
		);
	});
	it("canonicalizes approved folders and rejects filesystem-wide access", async () => {
		const root = await mkdtemp(join(tmpdir(), "kinema-editor-"));
		temporary.push(root);
		await mkdir(join(root, "media"));
		await symlink(join(root, "media"), join(root, "link"));
		expect(await approvedMediaRoots([join(root, "link"), join(root, "media")])).toEqual([
			await realpath(join(root, "media")),
		]);
		await expect(approvedMediaRoots(["/"])).rejects.toThrow();
		await expect(approvedMediaRoots(["relative"])).rejects.toThrow();
		await expect(approvedMediaRoots([42])).rejects.toThrow();
	});
	it("allocates a loopback host port", async () => {
		const port = await freeLoopbackPort();
		expect(port).toBeGreaterThan(0);
		expect(port).toBeLessThan(65536);
	});
});
