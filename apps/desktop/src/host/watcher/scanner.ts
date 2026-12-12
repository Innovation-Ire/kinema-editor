// Watches a workspace folder and reports video files once they stop changing.
//
// - fs.watch(root, { recursive: true }) (FSEvents on macOS) marks paths dirty;
//   events are debounced and only the touched paths are re-checked.
// - A periodic full rescan backs the watcher up (events can be dropped, and
//   some volumes don't deliver them at all).
// - A file is emitted (onFiles) only once its size and mtime have stayed the
//   same for `stabilityMs`, so a render still being written is ignored until
//   it stops growing. It is emitted again whenever it changes and settles.
// - A file that was emitted and then disappears is reported (onRemoved).
//   Paths listed in `known` (what the index already has) count as emitted, so
//   files deleted while the app was closed are reported after the first scan.
import { type Dirent, type FSWatcher, type Stats, watch } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { WorkspaceConfig } from "./config.ts";
import { classify, isIgnoredDir } from "./rules.ts";

export type ScannedFile = { relPath: string; absPath: string; size: number; mtimeMs: number };

export type ScannerOptions = {
	root: string;
	config: WorkspaceConfig;
	onFiles(files: ScannedFile[]): void;
	onRemoved(relPaths: string[]): void;
	/** Paths already indexed: reported as removed if the first full scan doesn't find them. */
	known?: Iterable<string>;
	/** Default `config.stabilityMs`. */
	stabilityMs?: number;
	/** Quiet time after a watch event before the touched paths are checked. Default 250 ms. */
	debounceMs?: number;
	/** Full rescan interval (0 disables). Default 30 s. */
	rescanIntervalMs?: number;
	/** How often unsettled files are re-checked. Default stabilityMs / 2, between 25 ms and 1 s. */
	settleIntervalMs?: number;
	/** Use fs.watch (default true). Tests may turn it off and rely on rescans. */
	watch?: boolean;
	/** Which files to consider. Default: classify(relPath, config) !== null. */
	include?(relPath: string): boolean;
	log?(level: "info" | "warn" | "error", message: string, extra?: unknown): void;
};

type Entry = {
	size: number;
	mtimeMs: number;
	/** When this size and mtime were first seen. */
	since: number;
	/** The current size and mtime have been emitted. */
	emitted: boolean;
	/** Emitted at least once (or known to the index): its removal is reported. */
	announced: boolean;
};

export class WorkspaceScanner {
	readonly root: string;
	private readonly opts: ScannerOptions;
	private readonly stabilityMs: number;
	private readonly debounceMs: number;
	private readonly settleIntervalMs: number;
	private readonly include: (relPath: string) => boolean;
	private readonly entries = new Map<string, Entry>();
	private readonly pending = new Set<string>();
	private readonly dirty = new Set<string>();
	private dirtyAll = false;
	private watcher: FSWatcher | null = null;
	private debounceTimer: NodeJS.Timeout | null = null;
	private settleTimer: NodeJS.Timeout | null = null;
	private rescanTimer: NodeJS.Timeout | null = null;
	private chain: Promise<void> = Promise.resolve();
	private queuedFull: Promise<void> | null = null;
	private busy = 0;
	private idleWaiters: (() => void)[] = [];
	private started = false;
	private stopped = false;

	constructor(opts: ScannerOptions) {
		this.opts = opts;
		this.root = opts.root;
		this.stabilityMs = Math.max(0, opts.stabilityMs ?? opts.config.stabilityMs);
		this.debounceMs = opts.debounceMs ?? 250;
		this.settleIntervalMs = opts.settleIntervalMs ?? Math.min(1000, Math.max(25, this.stabilityMs / 2));
		this.include = opts.include ?? ((relPath) => classify(relPath, opts.config) !== null);
		for (const relPath of opts.known ?? []) {
			this.entries.set(relPath, { size: -1, mtimeMs: -1, since: 0, emitted: false, announced: true });
		}
	}

	/** Starts watching and runs the first full scan (returned). */
	start(): Promise<void> {
		if (this.started) return this.rescan();
		this.started = true;
		if (this.opts.watch !== false) {
			try {
				this.watcher = watch(this.root, { recursive: true }, (_event, filename) => {
					this.markDirty(typeof filename === "string" ? filename : null);
				});
				this.watcher.on("error", (error) => {
					this.log("warn", "workspace.watch.failed", { root: this.root, error });
					this.watcher?.close();
					this.watcher = null;
				});
			} catch (error) {
				this.log("warn", "workspace.watch.failed", { root: this.root, error });
			}
		}
		const interval = this.opts.rescanIntervalMs ?? 30_000;
		if (interval > 0) {
			this.rescanTimer = setInterval(() => void this.rescan(), interval);
			this.rescanTimer.unref?.();
		}
		return this.rescan();
	}

	/** Stops watching and waits for a scan in progress. Nothing is emitted afterwards. */
	async stop(): Promise<void> {
		this.stopped = true;
		this.watcher?.close();
		this.watcher = null;
		for (const timer of [this.debounceTimer, this.settleTimer]) if (timer) clearTimeout(timer);
		if (this.rescanTimer) clearInterval(this.rescanTimer);
		this.debounceTimer = this.settleTimer = this.rescanTimer = null;
		await this.chain.catch(() => {});
		this.resolveIdle(true);
	}

	/** Walks the whole workspace now. Calls made while one is queued share it. */
	rescan(): Promise<void> {
		if (this.stopped) return Promise.resolve();
		if (this.queuedFull) return this.queuedFull;
		const run = this.enqueue(async () => {
			this.queuedFull = null;
			await this.scan(null);
		});
		this.queuedFull = run;
		return run;
	}

	/** Resolves once no scan is queued and every seen file has settled (been emitted). */
	idle(): Promise<void> {
		if (this.isIdle()) return Promise.resolve();
		return new Promise((resolve) => this.idleWaiters.push(resolve));
	}

	/** Paths currently waiting to settle. */
	pendingPaths(): string[] {
		return [...this.pending];
	}

	// -------------------------------------------------------------------------

	private log(level: "info" | "warn" | "error", message: string, extra?: unknown) {
		this.opts.log?.(level, message, extra);
	}

	private isIdle(): boolean {
		return (
			this.stopped ||
			(this.busy === 0 && this.pending.size === 0 && this.debounceTimer === null && !this.dirtyAll)
		);
	}

	private resolveIdle(force = false) {
		if (!force && !this.isIdle()) return;
		const waiters = this.idleWaiters;
		this.idleWaiters = [];
		for (const resolve of waiters) resolve();
	}

	private enqueue(task: () => Promise<void>): Promise<void> {
		this.busy++;
		const run = this.chain.then(async () => {
			if (this.stopped) return;
			try {
				await task();
			} catch (error) {
				this.log("error", "workspace.scan.failed", { root: this.root, error });
			}
		});
		this.chain = run.finally(() => {
			this.busy--;
			this.resolveIdle();
		});
		return this.chain;
	}

	private markDirty(relPath: string | null) {
		if (this.stopped) return;
		if (relPath === null) this.dirtyAll = true;
		else this.dirty.add(relPath.replaceAll("\\", "/"));
		if (this.debounceTimer) clearTimeout(this.debounceTimer);
		this.debounceTimer = setTimeout(() => {
			this.debounceTimer = null;
			if (this.dirtyAll) {
				this.dirtyAll = false;
				this.dirty.clear();
				void this.rescan();
				return;
			}
			const paths = [...this.dirty];
			this.dirty.clear();
			void this.enqueue(() => this.scan(paths));
		}, this.debounceMs);
		this.debounceTimer.unref?.();
	}

	/** Full scan (paths null) or a check of the given paths (files or folders). */
	private async scan(paths: string[] | null) {
		const seen = new Set<string>();
		const removed: string[] = [];
		if (paths === null) {
			for (const dir of this.scanRoots()) await this.walk(dir, seen);
			for (const relPath of this.entries.keys()) if (!seen.has(relPath)) removed.push(relPath);
		} else {
			for (const relPath of paths) {
				if (!relPath || relPath.split("/").includes("..")) continue;
				const abs = join(this.root, relPath);
				let info: Stats;
				try {
					info = await stat(abs);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
						this.log("warn", "workspace.scan.stat_failed", { path: abs, error });
						continue;
					}
					for (const key of this.entries.keys()) {
						if (key === relPath || key.startsWith(`${relPath}/`)) removed.push(key);
					}
					continue;
				}
				if (info.isDirectory()) {
					if (isIgnoredDir(relPath, this.opts.config)) continue;
					const under = new Set<string>();
					await this.walk(relPath, under);
					for (const key of this.entries.keys()) {
						if (key.startsWith(`${relPath}/`) && !under.has(key)) removed.push(key);
					}
				} else if (info.isFile() && this.include(relPath)) {
					this.observe(relPath, info.size, info.mtimeMs);
				}
			}
		}
		this.remove(removed);
		await this.settle();
	}

	/** Top-level folders to walk: configured folders not inside another configured folder. */
	private scanRoots(): string[] {
		const paths = this.opts.config.folders.map((f) => f.path);
		if (paths.includes("")) return [""];
		return paths.filter((p) => !paths.some((q) => q !== p && p.startsWith(`${q}/`)));
	}

	private async walk(relDir: string, seen: Set<string>) {
		const absDir = relDir ? join(this.root, relDir) : this.root;
		let dirents: Dirent[];
		try {
			dirents = await readdir(absDir, { withFileTypes: true });
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "ENOTDIR") {
				this.log("warn", "workspace.scan.readdir_failed", { path: absDir, error });
			}
			return;
		}
		for (const dirent of dirents) {
			if (this.stopped) return;
			const relPath = relDir ? `${relDir}/${dirent.name}` : dirent.name;
			let isDir = dirent.isDirectory();
			let isFile = dirent.isFile();
			if (dirent.isSymbolicLink()) {
				// Follow links to files; never follow links to folders (loops, other volumes).
				try {
					const target = await stat(join(this.root, relPath));
					isFile = target.isFile();
					isDir = false;
				} catch {
					continue;
				}
			}
			if (isDir) {
				if (!isIgnoredDir(relPath, this.opts.config)) await this.walk(relPath, seen);
				continue;
			}
			if (!isFile || !this.include(relPath)) continue;
			try {
				const info = await stat(join(this.root, relPath));
				seen.add(relPath);
				this.observe(relPath, info.size, info.mtimeMs);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
					this.log("warn", "workspace.scan.stat_failed", { path: relPath, error });
				}
			}
		}
	}

	private observe(relPath: string, size: number, mtimeMs: number) {
		const entry = this.entries.get(relPath);
		if (!entry || entry.size !== size || entry.mtimeMs !== mtimeMs) {
			this.entries.set(relPath, {
				size,
				mtimeMs,
				since: Date.now(),
				emitted: false,
				announced: entry?.announced ?? false,
			});
			this.pending.add(relPath);
		} else if (!entry.emitted) {
			this.pending.add(relPath);
		}
	}

	private remove(relPaths: string[]) {
		const announced: string[] = [];
		for (const relPath of new Set(relPaths)) {
			const entry = this.entries.get(relPath);
			if (!entry) continue;
			this.entries.delete(relPath);
			this.pending.delete(relPath);
			if (entry.announced) announced.push(relPath);
		}
		if (announced.length > 0 && !this.stopped) {
			try {
				this.opts.onRemoved(announced);
			} catch (error) {
				this.log("error", "workspace.scan.callback_failed", { error });
			}
		}
	}

	/** Re-checks unsettled files; emits those unchanged for stabilityMs; re-arms itself while any remain. */
	private async settle() {
		if (this.settleTimer) {
			clearTimeout(this.settleTimer);
			this.settleTimer = null;
		}
		const ready: ScannedFile[] = [];
		const gone: string[] = [];
		const now = Date.now();
		for (const relPath of [...this.pending]) {
			const entry = this.entries.get(relPath);
			if (!entry) {
				this.pending.delete(relPath);
				continue;
			}
			if (now - entry.since < this.stabilityMs) continue;
			const absPath = join(this.root, relPath);
			try {
				const info = await stat(absPath);
				if (info.size !== entry.size || info.mtimeMs !== entry.mtimeMs) {
					this.observe(relPath, info.size, info.mtimeMs);
					continue;
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") gone.push(relPath);
				else this.log("warn", "workspace.scan.stat_failed", { path: absPath, error });
				continue;
			}
			entry.emitted = true;
			entry.announced = true;
			this.pending.delete(relPath);
			ready.push({ relPath, absPath, size: entry.size, mtimeMs: entry.mtimeMs });
		}
		this.remove(gone);
		if (ready.length > 0 && !this.stopped) {
			try {
				this.opts.onFiles(ready);
			} catch (error) {
				this.log("error", "workspace.scan.callback_failed", { error });
			}
		}
		if (this.pending.size > 0 && !this.stopped) {
			this.settleTimer = setTimeout(() => {
				this.settleTimer = null;
				void this.enqueue(() => this.settle());
			}, this.settleIntervalMs);
			this.settleTimer.unref?.();
		}
	}
}
