import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type MountedCard, VolumeWatcher } from "../src/main/offload/volumes.ts";
import { makeSonyCard, tempDir } from "./offload-fixtures.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("volume watcher", () => {
	it("reports each mounted card once, skips other volumes and the boot volume link, and notices unmounts", async () => {
		const base = tempDir();
		dirs.push(base);
		const root = join(base, "Volumes");
		mkdirSync(join(root, "Backup"), { recursive: true });
		writeFileSync(join(root, "Backup", "file.bin"), "x");
		symlinkSync("/", join(root, "Macintosh HD"));
		const cards: MountedCard[] = [];
		const gone: string[] = [];
		const watcher = new VolumeWatcher({
			root,
			onCard: (c) => {
				cards.push(c);
			},
			onUnmount: (p) => gone.push(p),
			log: () => undefined,
		});
		await watcher.check();
		expect(cards).toEqual([]);

		makeSonyCard(join(root, "A042"), { clips: 1 });
		await watcher.check();
		await watcher.check();
		expect(cards.map((c) => [c.volumeName, c.scan.clips.length])).toEqual([["A042", 1]]);
		expect(watcher.cards()).toEqual([join(root, "A042")]);

		renameSync(join(root, "A042"), join(base, "A042"));
		await watcher.check();
		expect(gone).toEqual([join(root, "A042")]);

		// Mounted again: reported again.
		renameSync(join(base, "A042"), join(root, "A042"));
		await watcher.check();
		expect(cards).toHaveLength(2);
	});

	it("gives a mount that isn't a card yet a few more looks (it may still be settling)", async () => {
		const base = tempDir();
		dirs.push(base);
		const root = join(base, "Volumes");
		mkdirSync(join(root, "A043"), { recursive: true });
		const cards: MountedCard[] = [];
		const watcher = new VolumeWatcher({
			root,
			attempts: 3,
			onCard: (c) => void cards.push(c),
			onUnmount: () => undefined,
			log: () => undefined,
		});
		await watcher.check();
		makeSonyCard(join(root, "A043"), { clips: 1 });
		await watcher.check();
		expect(cards).toHaveLength(1);
	});
});
