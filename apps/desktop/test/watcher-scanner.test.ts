import { appendFile, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultWorkspaceConfig } from "../src/host/watcher/config.ts";
import { type ScannedFile, WorkspaceScanner } from "../src/host/watcher/scanner.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, timeoutMs = 5000) {
	const until = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > until) throw new Error("Timed out waiting.");
		await sleep(10);
	}
}

describe("WorkspaceScanner", () => {
	const cleanup: (() => Promise<void>)[] = [];
	afterEach(async () => {
		for (const fn of cleanup.splice(0).reverse()) await fn();
	});

	async function setup(opts: { watch?: boolean; stabilityMs?: number; known?: string[] } = {}) {
		const root = await mkdtemp(join(tmpdir(), "kinema-scan-"));
		await mkdir(join(root, "raws"));
		await mkdir(join(root, "output"));
		const emitted: ScannedFile[][] = [];
		const removed: string[][] = [];
		const scanner = new WorkspaceScanner({
			root,
			config: defaultWorkspaceConfig(),
			stabilityMs: opts.stabilityMs ?? 150,
			settleIntervalMs: 20,
			debounceMs: 20,
			rescanIntervalMs: 0,
			watch: opts.watch ?? false,
			known: opts.known,
			onFiles: (files) => emitted.push(files),
			onRemoved: (paths) => removed.push(paths),
		});
		cleanup.push(async () => {
			await scanner.stop();
			await rm(root, { recursive: true, force: true });
		});
		const paths = () => emitted.flat().map((f) => f.relPath);
		return { root, scanner, emitted, removed, paths };
	}

	it("emits files only after they stop changing", async () => {
		const { root, scanner, emitted, paths } = await setup({ stabilityMs: 200 });
		const file = join(root, "output", "final_1.mp4");
		await writeFile(file, "a");
		await scanner.start();
		// Grow the file in steps, each well inside the stability window.
		for (let i = 0; i < 5; i++) {
			await sleep(60);
			await appendFile(file, "more bytes");
			await scanner.rescan();
			expect(emitted).toHaveLength(0);
		}
		await scanner.idle();
		expect(paths()).toEqual(["output/final_1.mp4"]);
		expect(emitted[0]?.[0]).toMatchObject({ absPath: file, size: 1 + 5 * "more bytes".length });
		// Settled and unchanged: not emitted again.
		await scanner.rescan();
		await scanner.idle();
		expect(emitted).toHaveLength(1);
	});

	it("ignores partial names, hidden files, scratch work and other folders", async () => {
		const { root, scanner, paths } = await setup({ stabilityMs: 30 });
		await mkdir(join(root, "cinescratch"));
		await mkdir(join(root, "output", ".cache"));
		await mkdir(join(root, "output", "teasers"));
		await writeFile(join(root, "output", "final_2.mp4.part"), "x");
		await writeFile(join(root, "output", "final_2.mp4.crdownload"), "x");
		await writeFile(join(root, "output", ".final_2.mp4"), "x");
		await writeFile(join(root, "output", ".cache", "final_2.mp4"), "x");
		await writeFile(join(root, "cinescratch", "try.mp4"), "x");
		await writeFile(join(root, "notes.mp4"), "x");
		await writeFile(join(root, "output", "readme.txt"), "x");
		await writeFile(join(root, "output", "teasers", "teaser_1.mp4"), "x");
		await writeFile(join(root, "raws", "A001.MOV"), "x");
		await scanner.start();
		await scanner.idle();
		expect(paths().sort()).toEqual(["output/teasers/teaser_1.mp4", "raws/A001.MOV"]);
		// A partial download renamed to its final name is picked up then.
		await rename(join(root, "output", "final_2.mp4.part"), join(root, "output", "final_2.mp4"));
		await scanner.rescan();
		await scanner.idle();
		expect(paths()).toContain("output/final_2.mp4");
	});

	it("reports removals of emitted files only", async () => {
		const { root, scanner, removed } = await setup({ stabilityMs: 30 });
		await writeFile(join(root, "raws", "a.mov"), "x");
		await writeFile(join(root, "raws", "b.mov"), "x");
		await scanner.start();
		await scanner.idle();
		await rm(join(root, "raws", "a.mov"));
		await writeFile(join(root, "raws", "c.mov"), "x");
		await rm(join(root, "raws", "c.mov")); // never settled: not reported
		await scanner.rescan();
		await scanner.idle();
		expect(removed).toEqual([["raws/a.mov"]]);
	});

	it("reports known paths that are gone after the first scan", async () => {
		const { root, scanner, removed, paths } = await setup({
			stabilityMs: 30,
			known: ["raws/kept.mov", "raws/deleted.mov"],
		});
		await writeFile(join(root, "raws", "kept.mov"), "x");
		await scanner.start();
		await scanner.idle();
		expect(removed).toEqual([["raws/deleted.mov"]]);
		expect(paths()).toEqual(["raws/kept.mov"]);
	});

	it("notices changes through fs.watch without a manual rescan", async () => {
		const { root, scanner, removed, paths } = await setup({ watch: true, stabilityMs: 50 });
		await scanner.start();
		await writeFile(join(root, "output", "final_1.mp4"), "x");
		await waitFor(() => paths().includes("output/final_1.mp4"));
		await mkdir(join(root, "raws", "day2"));
		await writeFile(join(root, "raws", "day2", "clip.mov"), "x");
		await waitFor(() => paths().includes("raws/day2/clip.mov"));
		await rm(join(root, "raws", "day2"), { recursive: true });
		await waitFor(() => removed.flat().includes("raws/day2/clip.mov"));
	});

	it("emits a file again when it changes after settling", async () => {
		const { root, scanner, emitted } = await setup({ stabilityMs: 30 });
		const file = join(root, "output", "final_1.mp4");
		await writeFile(file, "one");
		await scanner.start();
		await scanner.idle();
		await sleep(20);
		await writeFile(file, "two two");
		await scanner.rescan();
		await scanner.idle();
		expect(emitted.flat().map((f) => f.size)).toEqual([3, 7]);
	});
});
