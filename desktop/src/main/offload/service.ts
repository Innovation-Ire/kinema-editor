// Card offload, end to end, in the main process:
//
//   card mounted ──▶ prompt (in the window, and a notification) ──▶ owner confirms
//     ──▶ copy every file to <destination>/<card name>/ with SHA-256
//     ──▶ read every copy back and compare ──▶ "Safe to eject"
//     ──▶ clips queue for upload from the copy, to the cloud Kinema
//
// Nothing copies until the user confirms (start). Electron-free: main.ts
// passes the notification, eject and upload pieces in, so the tests run it
// on a folder of fake cards.
//
// Files in userData/offload/: jobs.json (offloads and their outcome),
// uploads.json (the upload queue), ledger.json (clips already offloaded and
// verified, so a card with nothing new isn't offered again), prefs.json (the
// last destination and folder).
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, stat, statfs } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type {
	DetectedCard,
	OffloadDestination,
	OffloadFolder,
	OffloadJob,
	OffloadPhase,
	OffloadProblem,
	OffloadProgress,
	OffloadStartOptions,
	OffloadState,
} from "../../shared/bridge.ts";
import { writeFileAtomically } from "../atomic-file.ts";
import type { DedupeLookup, UploadRunner } from "./cli-upload.ts";
import { OffloadError, type ProgressEvent, runOffload } from "./copier.ts";
import {
	type CardScan,
	clipKey,
	defaultCardName,
	isInsidePath,
	isSystemName,
	sanitizeCardName,
	scanCard,
} from "./layouts.ts";
import type { OffloadManifest } from "./manifest.ts";
import { UploadQueue } from "./upload-queue.ts";
import { type MountedCard, VolumeWatcher } from "./volumes.ts";

export type Notice = { title: string; body: string; cardId?: string };

export type OffloadServiceOptions = {
	dataDir: string;
	/** The cloud API uploads go to (the remote team), e.g. https://kinema-api.example.com. */
	server: string;
	upload: UploadRunner;
	lookup: DedupeLookup;
	/** A native notification; clicking it should show the window. */
	notify(notice: Notice): void;
	/** `diskutil eject <mountPath>`. */
	eject(mountPath: string): Promise<void>;
	onChange(state: OffloadState): void;
	log(level: "info" | "warn" | "error", message: string): void;
	/** Where volumes mount (tests use a folder). */
	volumesRoot?: string;
	pollMs?: number;
	now?(): number;
	/** Passed to the copier (tests use small chunks and fake free space). */
	copy?: { chunkBytes?: number; freeBytes?(path: string): Promise<number | null> };
	retryDelaysMs?: number[];
};

type JobRecord = {
	id: string;
	cardId: string;
	cardName: string;
	volumeName: string;
	mountPath: string;
	layout: { id: string; name: string };
	destination: string;
	copyRoot: string;
	folder: OffloadFolder;
	server: string;
	phase: OffloadPhase;
	problem: OffloadProblem | null;
	mismatches: { path: string; expected: string; actual: string }[];
	ejected: boolean;
	startedAt: number;
	finishedAt: number | null;
};

type Pending = { card: DetectedCard; mount: MountedCard };
type Running = { controller: AbortController; done: Promise<void> };

const ID = /^\w[\w-]{0,127}$/;
const EMPTY_PROGRESS: OffloadProgress = {
	bytesDone: 0,
	bytesTotal: 0,
	filesDone: 0,
	filesTotal: 0,
	currentFile: null,
	bytesPerSecond: null,
	etaSeconds: null,
};

const hash16 = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

export function cardIdFor(volumeName: string, scan: CardScan): string {
	return `card_${hash16([volumeName, ...scan.clips.map((c) => clipKey(volumeName, c))].join("\n"))}`;
}

export const jobIdFor = (copyRoot: string) => `off_${hash16(copyRoot)}`;

export function formatSize(bytes: number): string {
	if (bytes >= 1e12) return `${(bytes / 1e12).toFixed(1)} TB`;
	if (bytes >= 1e9) return `${Math.round(bytes / 1e9)} GB`;
	if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`;
	return `${Math.max(1, Math.round(bytes / 1e3))} KB`;
}

export class OffloadService {
	private jobs: JobRecord[] = [];
	private ledger = new Set<string>();
	private prefs: { destination: string | null; folder: OffloadFolder | null } = {
		destination: null,
		folder: null,
	};
	private readonly pending = new Map<string, Pending>();
	/** Mounted cards by mount path (also those not offered: nothing new on them). */
	private readonly mounted = new Map<string, MountedCard>();
	private readonly running = new Map<string, Running>();
	private readonly progress = new Map<string, { copy: OffloadProgress; verify: OffloadProgress }>();
	private readonly queue: UploadQueue;
	private readonly watcher: VolumeWatcher;
	private readonly now: () => number;
	private destinations: OffloadDestination[] = [];

	constructor(private readonly opts: OffloadServiceOptions) {
		this.now = opts.now ?? Date.now;
		this.queue = new UploadQueue({
			file: join(opts.dataDir, "uploads.json"),
			upload: opts.upload,
			lookup: opts.lookup,
			onChange: () => this.emit(),
			log: opts.log,
			now: this.now,
			...(opts.retryDelaysMs ? { retryDelaysMs: opts.retryDelaysMs } : {}),
		});
		this.watcher = new VolumeWatcher({
			...(opts.volumesRoot ? { root: opts.volumesRoot } : {}),
			...(opts.pollMs ? { pollMs: opts.pollMs } : {}),
			onCard: (card) => this.onCard(card),
			onUnmount: (mountPath) => this.onUnmount(mountPath),
			log: opts.log,
		});
	}

	// ---- lifecycle

	/** Loads the saved state. Offloads cut short by a quit become paused; uploads continue. */
	async load(): Promise<void> {
		await mkdir(this.opts.dataDir, { recursive: true });
		const json = async <T>(name: string, fallback: T): Promise<T> => {
			try {
				return JSON.parse(await readFile(join(this.opts.dataDir, name), "utf8")) as T;
			} catch {
				return fallback;
			}
		};
		this.jobs = (await json<{ jobs?: JobRecord[] }>("jobs.json", {})).jobs ?? [];
		for (const job of this.jobs) {
			if (job.phase === "copying" || job.phase === "verifying") {
				job.phase = "paused";
				job.problem = { code: "cancelled", message: "Kinema quit before the offload finished.", path: null };
			}
		}
		this.ledger = new Set((await json<{ clips?: string[] }>("ledger.json", {})).clips ?? []);
		this.prefs = { destination: null, folder: null, ...(await json("prefs.json", {})) };
		await this.queue.load();
	}

	/** Starts watching for cards and resumes queued uploads. */
	activate(options: { watch: boolean }): void {
		this.queue.kick();
		// Not watching (bench-hidden, KINEMA_DESKTOP_CARD_OFFLOAD=0): no look at the mounted drives either.
		if (!options.watch) return;
		this.watcher.start();
		void this.refreshDestinations();
	}

	stop(): void {
		this.watcher.stop();
		this.queue.pause();
		for (const run of this.running.values()) run.controller.abort();
	}

	/** Sleep: uploads stop (and resume from their state on wake). */
	suspend(): void {
		this.queue.pause();
	}

	wake(): void {
		this.queue.resume();
		void this.watcher.check();
	}

	/** Runs a volume check now (tests, and after wake). */
	checkVolumes(): Promise<void> {
		return this.watcher.check();
	}

	/** Resolves when no offload is running and the upload queue is idle (tests). */
	async settled(): Promise<void> {
		for (;;) {
			const runs = [...this.running.values()].map((r) => r.done);
			if (runs.length === 0) break;
			await Promise.all(runs);
		}
		await this.queue.idle();
	}

	// ---- detection

	private async onCard(card: MountedCard): Promise<void> {
		this.mounted.set(card.mountPath, card);
		const keys = card.scan.clips.map((c) => clipKey(card.volumeName, c));
		const unfinished = this.jobs.find(
			(j) => j.volumeName === card.volumeName && j.phase !== "verified" && !this.running.has(j.id),
		);
		for (const job of this.jobs) if (job.volumeName === card.volumeName) job.mountPath = card.mountPath;
		if (!unfinished && keys.every((k) => this.ledger.has(k))) {
			this.opts.log("info", `${card.volumeName}: already offloaded, nothing new; not offering it`);
			this.emit();
			return;
		}
		if ([...this.running.keys()].some((id) => this.job(id)?.volumeName === card.volumeName)) return;
		const clipBytes = card.scan.clips.reduce((sum, c) => sum + c.sizeBytes, 0);
		const detected: DetectedCard = {
			id: cardIdFor(card.volumeName, card.scan),
			volumeName: card.volumeName,
			mountPath: card.mountPath,
			layout: card.scan.layout,
			clipCount: card.scan.clips.length,
			clipBytes,
			fileCount: card.scan.files.length,
			totalBytes: card.scan.files.reduce((sum, f) => sum + f.sizeBytes, 0),
			detectedAt: this.now(),
			defaultName: defaultCardName(card.volumeName, new Date(this.now())),
			resumable: unfinished
				? { jobId: unfinished.id, destination: unfinished.destination, cardName: unfinished.cardName }
				: null,
		};
		this.pending.set(detected.id, { card: detected, mount: card });
		await this.refreshDestinations();
		this.opts.notify({
			title: `Card ${card.volumeName} detected`,
			body: `${detected.clipCount} clip${detected.clipCount === 1 ? "" : "s"}, ${formatSize(clipBytes)}. Click to offload it.`,
			cardId: detected.id,
		});
		this.emit();
	}

	private onUnmount(mountPath: string): void {
		this.mounted.delete(mountPath);
		for (const [id, p] of this.pending) if (p.mount.mountPath === mountPath) this.pending.delete(id);
		this.emit();
	}

	// ---- the bridge's operations

	state(): OffloadState {
		return {
			cards: [...this.pending.values()].map((p) => p.card),
			jobs: this.jobs.map((job) => this.view(job)),
			prefs: { ...this.prefs },
			destinations: this.destinations,
		};
	}

	async start(input: OffloadStartOptions): Promise<OffloadJob> {
		const pending = typeof input?.cardId === "string" ? this.pending.get(input.cardId) : undefined;
		if (!pending) throw new Error("That card is no longer waiting; plug it in again.");
		const folder = input.folder;
		if (!folder || typeof folder.id !== "string" || !ID.test(folder.id) || typeof folder.name !== "string") {
			throw new Error("Pick a Kinema folder for the clips.");
		}
		const cardName = sanitizeCardName(typeof input.cardName === "string" ? input.cardName : "");
		if (!cardName) throw new Error("Give the card a name.");
		if (typeof input.destination !== "string" || !isAbsolute(input.destination)) {
			throw new Error("Pick a destination folder.");
		}
		let destination: string;
		try {
			destination = await realpath(input.destination);
			if (!(await stat(destination)).isDirectory()) throw new Error("not a folder");
		} catch {
			throw new Error(`${input.destination} isn't an available folder.`);
		}
		const mountPath = await realpath(pending.mount.mountPath).catch(() => pending.mount.mountPath);
		if (isInsidePath(mountPath, destination)) throw new Error("The destination can't be on the card itself.");
		const copyRoot = join(destination, cardName);
		const id = jobIdFor(copyRoot);
		if (this.running.has(id)) throw new Error("That offload is already running.");
		const existing = this.job(id);
		if (existing && existing.volumeName !== pending.card.volumeName) {
			throw new Error(`${copyRoot} already holds card ${existing.volumeName}; choose another card name.`);
		}
		const record: JobRecord = {
			...(existing ?? {
				id,
				startedAt: this.now(),
				ejected: false,
			}),
			id,
			cardId: pending.card.id,
			cardName,
			volumeName: pending.card.volumeName,
			mountPath: pending.mount.mountPath,
			layout: pending.card.layout,
			destination,
			copyRoot,
			folder: { id: folder.id, name: folder.name.slice(0, 200) },
			server: existing?.server ?? this.opts.server,
			phase: "copying",
			problem: null,
			mismatches: [],
			ejected: false,
			finishedAt: null,
			startedAt: existing?.startedAt ?? this.now(),
		};
		if (!existing) this.jobs.unshift(record);
		else Object.assign(existing, record);
		// A different job for the same card that was never finished is replaced by this one.
		this.jobs = this.jobs.filter(
			(j) => j.id === id || j.volumeName !== record.volumeName || j.phase === "verified",
		);
		this.pending.delete(pending.card.id);
		this.prefs = { destination, folder: record.folder };
		await this.saveJobs();
		await this.saveJson("prefs.json", this.prefs);
		this.run(this.job(id) as JobRecord, pending.mount.scan);
		return this.view(this.job(id) as JobRecord);
	}

	async dismiss(cardId: string): Promise<void> {
		this.pending.delete(cardId);
		this.emit();
	}

	async cancel(jobId: string): Promise<void> {
		const run = this.running.get(jobId);
		if (!run) throw new Error("That offload isn't running.");
		run.controller.abort();
		await run.done;
	}

	async resume(jobId: string): Promise<void> {
		const job = this.need(jobId);
		if (this.running.has(jobId)) return;
		if (job.phase === "verified") throw new Error("That offload is already verified.");
		const scan = await scanCard(job.mountPath).catch(() => null);
		if (!scan) throw new Error(`Plug card ${job.volumeName} in again to resume.`);
		for (const [id, p] of this.pending) if (p.card.volumeName === job.volumeName) this.pending.delete(id);
		job.phase = "copying";
		job.problem = null;
		job.mismatches = [];
		await this.saveJobs();
		this.run(job, scan);
	}

	async retryUploads(jobId: string): Promise<void> {
		this.need(jobId);
		await this.queue.retry(jobId);
	}

	async eject(jobId: string): Promise<void> {
		const job = this.need(jobId);
		if (!this.safeToEject(job)) throw new Error("Not every file is verified yet; keep the card in.");
		if (!this.mounted.has(job.mountPath)) throw new Error(`Card ${job.volumeName} isn't mounted.`);
		await this.opts.eject(job.mountPath);
		job.ejected = true;
		await this.saveJobs();
		this.onUnmount(job.mountPath);
	}

	async forget(jobId: string): Promise<void> {
		const job = this.need(jobId);
		if (this.running.has(jobId)) throw new Error("Stop the offload first.");
		const uploading = this.queue
			.forJob(jobId)
			.some((i) => i.status === "queued" || i.status === "uploading" || i.status === "checking");
		if (uploading) throw new Error("Its clips are still uploading.");
		await this.queue.removeJob(jobId);
		this.jobs = this.jobs.filter((j) => j !== job);
		await this.saveJobs();
	}

	// ---- running an offload

	private run(job: JobRecord, scan: CardScan): void {
		const controller = new AbortController();
		this.progress.set(job.id, { copy: { ...EMPTY_PROGRESS }, verify: { ...EMPTY_PROGRESS } });
		const done = this.runOnce(job, scan, controller.signal).finally(() => {
			this.running.delete(job.id);
			this.emit();
		});
		this.running.set(job.id, { controller, done });
		this.emit();
	}

	private async runOnce(job: JobRecord, scan: CardScan, signal: AbortSignal): Promise<void> {
		const onProgress = (event: ProgressEvent) => {
			const p = this.progress.get(job.id);
			if (!p) return;
			const { phase, ...rest } = event;
			if (phase === "copying") p.copy = rest;
			else p.verify = rest;
			if (job.phase !== phase && (job.phase === "copying" || job.phase === "verifying")) job.phase = phase;
			this.emit();
		};
		let manifest: OffloadManifest;
		try {
			manifest = await runOffload(
				{
					sourceRoot: job.mountPath,
					copyRoot: job.copyRoot,
					card: {
						id: job.cardId,
						name: job.cardName,
						volumeName: job.volumeName,
						layout: job.layout,
						sourceRoot: job.mountPath,
					},
					files: scan.files,
					clips: new Set(scan.clips.map((c) => c.relPath)),
				},
				{
					signal,
					onProgress,
					now: this.now,
					...(this.opts.copy?.chunkBytes ? { chunkBytes: this.opts.copy.chunkBytes } : {}),
					...(this.opts.copy?.freeBytes ? { freeBytes: this.opts.copy.freeBytes } : {}),
				},
			);
		} catch (error) {
			const problem: OffloadProblem =
				error instanceof OffloadError
					? { code: error.code, message: error.message, path: error.path }
					: { code: "io_error", message: (error as Error).message, path: null };
			job.problem = problem;
			job.phase = ["card_removed", "cancelled", "destination_missing"].includes(problem.code)
				? "paused"
				: "failed";
			this.opts.log("warn", `offload ${job.cardName}: ${problem.code}: ${problem.message}`);
			await this.saveJobs();
			return;
		}
		job.finishedAt = this.now();
		job.mismatches = manifest.files
			.filter((f) => f.status === "mismatch")
			.map((f) => ({ path: f.path, expected: f.sha256 ?? "", actual: f.verifiedSha256 ?? "" }));
		if (manifest.state !== "verified") {
			job.phase = "failed";
			job.problem = {
				code: "mismatch",
				message: `${job.mismatches.length} file${job.mismatches.length === 1 ? "" : "s"} didn't match the card after copying. Keep the card; resume copies them again.`,
				path: job.mismatches[0]?.path ?? null,
			};
			await this.saveJobs();
			this.opts.notify({
				title: `Card ${job.volumeName}: copy didn't verify`,
				body: `${job.mismatches.length} file(s) differ from the card. Don't eject it.`,
			});
			return;
		}
		job.phase = "verified";
		job.problem = null;
		for (const clip of scan.clips) this.ledger.add(clipKey(job.volumeName, clip));
		await this.saveJson("ledger.json", { version: 1, clips: [...this.ledger] });
		await this.saveJobs();
		this.opts.notify({
			title: `Card ${job.volumeName} is safe to eject`,
			body: `${manifest.files.length} files copied and verified to ${job.copyRoot}. Uploading the clips now.`,
		});
		await this.queue.enqueue(
			manifest.files
				.filter((f) => f.clip && f.status === "verified" && f.sha256)
				.map((f) => ({
					jobId: job.id,
					path: join(job.copyRoot, f.path),
					relPath: f.path,
					sha256: f.sha256 as string,
					sizeBytes: f.sizeBytes,
					folderId: job.folder.id,
					server: job.server,
				})),
		);
	}

	// ---- views and storage

	private safeToEject(job: JobRecord): boolean {
		return job.phase === "verified" && job.mismatches.length === 0 && !this.running.has(job.id);
	}

	private view(job: JobRecord): OffloadJob {
		const items = this.queue.forJob(job.id);
		const p = this.progress.get(job.id);
		return {
			id: job.id,
			cardName: job.cardName,
			volumeName: job.volumeName,
			mountPath: job.mountPath,
			layoutName: job.layout.name,
			copyRoot: job.copyRoot,
			folder: job.folder,
			phase: job.phase,
			safeToEject: this.safeToEject(job),
			cardPresent: this.mounted.has(job.mountPath),
			ejected: job.ejected,
			copy: p?.copy ?? { ...EMPTY_PROGRESS },
			verify: p?.verify ?? { ...EMPTY_PROGRESS },
			mismatches: job.mismatches,
			problem: job.problem,
			uploads: {
				total: items.length,
				done: items.filter((i) => i.status === "done").length,
				skipped: items.filter((i) => i.status === "skipped").length,
				failed: items.filter((i) => i.status === "failed" || i.status === "blocked").length,
				started: job.phase === "verified",
				items: items.map((i) => ({
					path: i.relPath,
					status: i.status,
					videoId: i.videoId,
					fraction: i.fraction,
					stage: i.stage,
					message: i.message,
				})),
			},
			startedAt: job.startedAt,
			finishedAt: job.finishedAt,
		};
	}

	private job(id: string): JobRecord | undefined {
		return this.jobs.find((j) => j.id === id);
	}

	private need(id: unknown): JobRecord {
		const job = typeof id === "string" ? this.job(id) : undefined;
		if (!job) throw new Error("No such offload.");
		return job;
	}

	/** Mounted drives that can take a copy (not a card), with the last destination first. */
	private async refreshDestinations(): Promise<void> {
		const root = this.opts.volumesRoot ?? "/Volumes";
		const free = async (path: string) => {
			try {
				const s = await statfs(path);
				return s.bavail * s.bsize;
			} catch {
				return null;
			}
		};
		const out: OffloadDestination[] = [];
		if (this.prefs.destination) {
			out.push({
				path: this.prefs.destination,
				label: this.prefs.destination,
				freeBytes: await free(this.prefs.destination),
				kind: "last",
			});
		}
		for (const name of await readdir(root).catch(() => [] as string[])) {
			if (name.startsWith(".") || isSystemName(name)) continue;
			const path = join(root, name);
			if (this.mounted.has(path)) continue;
			if (!(await lstat(path).catch(() => null))?.isDirectory()) continue;
			if (out.some((d) => d.path === path)) continue;
			out.push({ path, label: name, freeBytes: await free(path), kind: "volume" });
		}
		this.destinations = out;
	}

	private async saveJobs(): Promise<void> {
		await this.saveJson("jobs.json", { version: 1, jobs: this.jobs });
		this.emit();
	}

	private async saveJson(name: string, value: unknown): Promise<void> {
		try {
			await writeFileAtomically(join(this.opts.dataDir, name), `${JSON.stringify(value, null, "\t")}\n`);
		} catch (error) {
			this.opts.log("error", `couldn't save ${name}: ${(error as Error).message}`);
		}
	}

	private emit(): void {
		this.opts.onChange(this.state());
	}
}
