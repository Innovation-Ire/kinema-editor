// The background upload queue for offloaded clips: one clip at a time, from
// the verified copy, persisted (userData/offload/uploads.json) after every
// change so it survives a quit, a crash or sleep. An interrupted clip goes
// back to "queued"; uploading it again continues the CLI's server-side
// multipart upload from its state file.
//
// Before a job's clips upload, their SHA-256s (from the offload manifest) are
// looked up once: a clip Kinema already has is skipped.
import { readFile } from "node:fs/promises";
import type { OffloadUploadStatus } from "../../shared/bridge.ts";
import { writeFileAtomically } from "../atomic-file.ts";
import { type DedupeLookup, UploadFailure, type UploadRunner } from "./cli-upload.ts";

export type QueueItem = {
	id: string;
	jobId: string;
	/** Absolute path of the verified copy. */
	path: string;
	/** Relative to the card root. */
	relPath: string;
	sha256: string;
	sizeBytes: number;
	folderId: string;
	server: string;
	status: OffloadUploadStatus;
	videoId: string | null;
	stage: "proxy" | "source" | null;
	fraction: number | null;
	message: string | null;
	attempts: number;
	/** Not before this time (epoch ms), after a failed attempt. */
	notBefore: number;
	updatedAt: number;
};

export type QueueOptions = {
	file: string;
	upload: UploadRunner;
	lookup: DedupeLookup;
	onChange(items: QueueItem[]): void;
	log(level: "info" | "warn" | "error", message: string): void;
	/** Delays after the 1st, 2nd, … failed attempt; then the clip is failed. */
	retryDelaysMs?: number[];
	now?(): number;
	/** Timer for retries (tests replace it). */
	schedule?(fn: () => void, ms: number): { cancel(): void };
};

const DEFAULT_DELAYS = [30_000, 2 * 60_000, 10 * 60_000, 30 * 60_000];

export class UploadQueue {
	private items: QueueItem[] = [];
	private running: { item: QueueItem; controller: AbortController } | null = null;
	private loop: Promise<void> | null = null;
	private paused = false;
	private blocked: string | null = null;
	private timer: { cancel(): void } | null = null;
	private readonly checkedJobs = new Set<string>();
	private readonly now: () => number;

	constructor(private readonly opts: QueueOptions) {
		this.now = opts.now ?? Date.now;
	}

	async load(): Promise<QueueItem[]> {
		try {
			const parsed = JSON.parse(await readFile(this.opts.file, "utf8")) as { items?: QueueItem[] };
			this.items = (parsed.items ?? []).map((item) =>
				// In flight when the app stopped, or waiting on the user (the CLI may be set up now).
				item.status === "uploading" || item.status === "checking" || item.status === "blocked"
					? { ...item, status: "queued", fraction: null, stage: null }
					: item,
			);
		} catch {
			this.items = [];
		}
		return this.list();
	}

	list(): QueueItem[] {
		return this.items.map((item) => ({ ...item }));
	}

	forJob(jobId: string): QueueItem[] {
		return this.items.filter((i) => i.jobId === jobId).map((item) => ({ ...item }));
	}

	/** Adds clips (already queued ones are left as they are) and starts uploading. */
	async enqueue(
		items: Omit<
			QueueItem,
			"id" | "status" | "videoId" | "stage" | "fraction" | "message" | "attempts" | "notBefore" | "updatedAt"
		>[],
	): Promise<void> {
		for (const item of items) {
			const id = `${item.jobId}:${item.relPath}`;
			if (this.items.some((i) => i.id === id)) continue;
			this.items.push({
				...item,
				id,
				status: "queued",
				videoId: null,
				stage: null,
				fraction: null,
				message: null,
				attempts: 0,
				notBefore: 0,
				updatedAt: this.now(),
			});
		}
		await this.save();
		this.kick();
	}

	/** Failed and blocked clips of a job (or every job) go back to the queue. */
	async retry(jobId?: string): Promise<void> {
		this.blocked = null;
		for (const item of this.items) {
			if (
				(jobId === undefined || item.jobId === jobId) &&
				(item.status === "failed" || item.status === "blocked")
			) {
				Object.assign(item, { status: "queued", attempts: 0, notBefore: 0, message: null });
			}
		}
		if (jobId) this.checkedJobs.delete(jobId);
		await this.save();
		this.kick();
	}

	async removeJob(jobId: string): Promise<void> {
		if (this.running?.item.jobId === jobId) this.running.controller.abort();
		this.items = this.items.filter((i) => i.jobId !== jobId);
		await this.save();
	}

	/** Sleep or quit: stops the clip in flight (it resumes later from the CLI's state). */
	pause(): void {
		this.paused = true;
		this.timer?.cancel();
		this.running?.controller.abort();
	}

	resume(): void {
		this.paused = false;
		this.kick();
	}

	/** Resolves when the queue has nothing it can do right now (tests). */
	async idle(): Promise<void> {
		while (this.loop) await this.loop;
	}

	kick(): void {
		if (this.paused || this.loop) return;
		this.loop = this.drain().finally(() => {
			this.loop = null;
		});
	}

	private next(): QueueItem | undefined {
		const now = this.now();
		return this.items.find((i) => i.status === "queued" && i.notBefore <= now);
	}

	private async drain(): Promise<void> {
		for (;;) {
			if (this.paused || this.blocked) return;
			const item = this.next();
			if (!item) {
				this.scheduleRetry();
				return;
			}
			if (!this.checkedJobs.has(item.jobId)) {
				await this.dedupe(item.jobId, item.server);
				continue;
			}
			await this.run(item);
		}
	}

	private scheduleRetry(): void {
		this.timer?.cancel();
		const waiting = this.items.filter((i) => i.status === "queued").map((i) => i.notBefore);
		if (waiting.length === 0) return;
		const ms = Math.max(1000, Math.min(...waiting) - this.now());
		const schedule =
			this.opts.schedule ??
			((fn: () => void, delay: number) => {
				const t = setTimeout(fn, delay);
				t.unref?.();
				return { cancel: () => clearTimeout(t) };
			});
		this.timer = schedule(() => this.kick(), ms);
	}

	private async dedupe(jobId: string, server: string): Promise<void> {
		const queued = this.items.filter((i) => i.jobId === jobId && i.status === "queued");
		for (const item of queued) this.set(item, { status: "checking" });
		this.emit();
		let found: Map<string, string> | null = null;
		try {
			found = await this.opts.lookup(
				server,
				queued.map((i) => i.sha256),
			);
		} catch (error) {
			if (error instanceof UploadFailure && error.kind === "blocked") {
				for (const item of queued) this.set(item, { status: "blocked", message: error.message });
				this.blocked = error.message;
				await this.save();
				return;
			}
			this.opts.log("warn", `duplicate check failed: ${(error as Error).message}`);
		}
		if (found === null)
			this.opts.log("info", "duplicate check unavailable on the server; uploading every clip");
		for (const item of queued) {
			const existing = found?.get(item.sha256.toLowerCase());
			if (existing) {
				this.set(item, { status: "skipped", videoId: existing, message: "Already in Kinema" });
			} else {
				this.set(item, { status: "queued" });
			}
		}
		this.checkedJobs.add(jobId);
		await this.save();
	}

	private async run(item: QueueItem): Promise<void> {
		const controller = new AbortController();
		this.running = { item, controller };
		this.set(item, { status: "uploading", stage: null, fraction: null, message: null });
		await this.save();
		let lastEmit = 0;
		try {
			const { videoId } = await this.opts.upload(
				{ path: item.path, folderId: item.folderId, server: item.server },
				(progress) => {
					this.set(item, { stage: progress.stage, fraction: progress.fraction });
					const t = this.now();
					if (t - lastEmit > 500) {
						lastEmit = t;
						this.emit();
					}
				},
				controller.signal,
			);
			this.set(item, { status: "done", videoId, stage: null, fraction: 1, message: null });
		} catch (error) {
			const failure =
				error instanceof UploadFailure ? error : new UploadFailure((error as Error).message, "retry");
			if (controller.signal.aborted || this.paused) {
				// Paused (sleep, quit) or its job was removed: back in line, not a failed attempt.
				this.set(item, { status: "queued", stage: null, fraction: null });
			} else if (failure.kind === "blocked") {
				this.set(item, { status: "blocked", message: failure.message, stage: null });
				this.blocked = failure.message;
			} else if (failure.kind === "missing_file") {
				this.set(item, { status: "failed", message: failure.message, stage: null });
			} else {
				const delays = this.opts.retryDelaysMs ?? DEFAULT_DELAYS;
				const attempts = item.attempts + 1;
				const delay = delays[attempts - 1];
				this.set(
					item,
					delay === undefined
						? { status: "failed", attempts, message: failure.message, stage: null }
						: {
								status: "queued",
								attempts,
								notBefore: this.now() + delay,
								message: `Retrying: ${failure.message}`,
								stage: null,
							},
				);
			}
			this.opts.log("warn", `upload ${item.relPath}: ${failure.message}`);
		} finally {
			this.running = null;
		}
		await this.save();
	}

	private set(item: QueueItem, patch: Partial<QueueItem>): void {
		Object.assign(item, patch, { updatedAt: this.now() });
	}

	private emit(): void {
		this.opts.onChange(this.list());
	}

	private async save(): Promise<void> {
		try {
			await writeFileAtomically(
				this.opts.file,
				`${JSON.stringify({ version: 1, items: this.items }, null, "\t")}\n`,
			);
		} catch (error) {
			this.opts.log("error", `couldn't save the upload queue: ${(error as Error).message}`);
		}
		this.emit();
	}
}
