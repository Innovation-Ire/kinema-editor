import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PublishError, publishArgs, publishWithCli } from "../src/main/publish.ts";

describe("publish via the kinema CLI", () => {
	it("builds upload arguments for a new cut, a version and a variant", () => {
		expect(publishArgs({ path: "/p/final_3.mp4", title: "final_3", folderId: "fld_1" })).toEqual([
			"upload",
			"/p/final_3.mp4",
			"--kind",
			"cut",
			"--title",
			"final_3",
			"--json",
			"--project",
			"fld_1",
		]);
		expect(
			publishArgs({
				path: "/p/f.mp4",
				title: "f",
				folderId: "fld_1",
				versionOf: "vid_9",
				variant: "Steel blue",
			}),
		).toEqual([
			"upload",
			"/p/f.mp4",
			"--kind",
			"cut",
			"--title",
			"f",
			"--json",
			"--version-of",
			"vid_9",
			"--variant",
			"Steel blue",
		]);
		expect(
			publishArgs({ path: "/p/f.mp4", title: "f", folderId: "fld_1", variant: "Warm" }, false),
		).not.toContain("--variant");
		expect(() => publishArgs({ path: "/p/f.mp4", title: "f", folderId: "--yes" })).toThrow(PublishError);
		expect(() => publishArgs({ path: "/p/f.mp4", title: "f", folderId: "f", variant: " " })).toThrow(
			PublishError,
		);
	});

	it("reports a missing CLI, and parses the CLI's JSON (never passing the local token on)", async () => {
		await expect(
			publishWithCli({ path: "/p/f.mp4", title: "f", folderId: "f" }, { binary: null }),
		).rejects.toMatchObject({ code: "cli_missing" });
		const dir = mkdtempSync(join(tmpdir(), "kinema-cli-"));
		const fake = join(dir, "kinema");
		writeFileSync(
			fake,
			[
				"#!/bin/sh",
				'if [ -n "$KINEMA_API_KEY$KINEMA_SERVER" ]; then echo leaked >&2; exit 3; fi',
				`echo "$@" >> "${join(dir, "calls")}"`,
				'case "$*" in *--help*) echo "--project <id>"; exit 0;; esac',
				'case "$1" in api) echo \'{"video":{}}\'; exit 0;; esac',
				`echo '{"uploads":[{"videoId":"vid_cloud","server":"https://kinema-api.example.com","done":true}]}'`,
				"",
			].join("\n"),
			{ mode: 0o755 },
		);
		process.env.KINEMA_API_KEY = "knm_local";
		process.env.KINEMA_SERVER = "http://127.0.0.1:1";
		try {
			const result = await publishWithCli(
				{ path: "/p/f.mp4", title: "f", folderId: "fld_1", variant: "Warm" },
				{ binary: fake },
			);
			expect(result).toMatchObject({ cloudVideoId: "vid_cloud", server: "https://kinema-api.example.com" });
			// An older CLI without --variant: the label is set afterwards.
			const calls = readFileSync(join(dir, "calls"), "utf8").trim().split("\n");
			expect(calls[1]).not.toContain("--variant");
			expect(calls[2]).toBe('api PATCH /videos/vid_cloud --data {"variant":"Warm"} --json');
		} finally {
			delete process.env.KINEMA_API_KEY;
			delete process.env.KINEMA_SERVER;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
