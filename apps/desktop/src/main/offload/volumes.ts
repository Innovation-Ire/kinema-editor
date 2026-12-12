// Notices volumes mounted under /Volumes: fs.watch on the folder (instant),
// plus a periodic look (fs.watch can miss a quick unmount and remount). A new
// mount gets a few cheap layout checks (CardLayout.matches stats a couple of
// paths) and, only when a layout recognises it, a walk of its files.
// No native modules. Pure Node, with the root injectable for tests.
import { type FSWatcher, watch } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { type CardLayout, type CardScan, LAYOUTS, scanCard } from "./layouts.ts";

export type MountedCard = { volumeName: string; mountPath: string; scan: CardScan };

export type VolumeWatcherOptions = {
	root?: string;
	layouts?: readonly CardLayout[];
	pollMs?: number;
	/** A mount that isn't a card yet is checked this many times (the card may still be settling). */
	attempts?: number;
	onCard(card: MountedCard): void | Promise<void>;
	onUnmount(mountPath: string): void;
	log(level: "info" | "warn" | "error", message: string): void;
};

type Seen = { tries: number; card: boolean };

export class VolumeWatcher {
	private readonly root: string;
	private readonly seen = new Map<string, Seen>();
	private watcher: FSWatcher | null = null;
	private timer: ReturnType<typeof setInterval> | null = null;
	private scanning: Promise<void> | null = null;
	private again = false;

	constructor(private readonly opts: VolumeWatcherOptions) {
		this.root = opts.root ?? "/Volumes";
	}

	start(): void {
		try {
			this.watcher = watch(this.root, { persistent: false }, () => this.check());
			this.watcher.on("error", (error) => this.opts.log("warn", `watching ${this.root}: ${error.message}`));
		} catch (error) {
			this.opts.log("warn", `can't watch ${this.root} (${(error as Error).message}); polling only`);
		}
		this.timer = setInterval(() => this.check(), this.opts.pollMs ?? 4000);
		this.timer.unref?.();
		this.check();
	}

	stop(): void {
		this.watcher?.close();
		this.watcher = null;
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
	}

	/** Mount paths currently known to hold a card. */
	cards(): string[] {
		return [...this.seen.entries()].filter(([, s]) => s.card).map(([path]) => path);
	}

	/** Forget a mount so the next check scans it again (after an offload, or for a resumed card). */
	rescan(mountPath: string): void {
		this.seen.delete(mountPath);
		this.check();
	}

	/** Runs one check now (coalesced with any in flight). Resolves when it is done. */
	check(): Promise<void> {
		if (this.scanning) {
			this.again = true;
			return this.scanning;
		}
		this.scanning = this.scan()
			.catch((error: unknown) => this.opts.log("warn", `volume check failed: ${(error as Error).message}`))
			.finally(() => {
				this.scanning = null;
				if (this.again) {
					this.again = false;
					void this.check();
				}
			});
		return this.scanning;
	}

	private async scan(): Promise<void> {
		const names = await readdir(this.root).catch(() => [] as string[]);
		const present = new Set<string>();
		for (const name of names) {
			if (name.startsWith(".")) continue;
			const mountPath = join(this.root, name);
			// The boot volume is a symlink to /; a mount is a real directory.
			const st = await lstat(mountPath).catch(() => null);
			if (!st?.isDirectory()) continue;
			present.add(mountPath);
			const seen = this.seen.get(mountPath) ?? { tries: 0, card: false };
			this.seen.set(mountPath, seen);
			if (seen.card || seen.tries >= (this.opts.attempts ?? 3)) continue;
			seen.tries += 1;
			let scan: CardScan | null = null;
			try {
				scan = await scanCard(mountPath, this.opts.layouts ?? LAYOUTS);
			} catch (error) {
				this.opts.log("warn", `couldn't read ${mountPath}: ${(error as Error).message}`);
			}
			if (!scan) continue;
			seen.card = true;
			await this.opts.onCard({ volumeName: name, mountPath, scan });
		}
		for (const [mountPath, seen] of this.seen) {
			if (present.has(mountPath)) continue;
			this.seen.delete(mountPath);
			if (seen.card) this.opts.onUnmount(mountPath);
		}
	}
}
