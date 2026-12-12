// Indexes opened workspaces into the local Kinema through its real API, with
// the files referenced in place (never copied).
//
// How a file becomes a video: create the video (POST /videos, or a version or
// variant of a stack), start a multipart upload of its source, hand the upload
// to the R2 shim with linkUpload (the file on disk satisfies it), list the
// synthesized parts and complete. Processing then runs on its own.
//
// Rules (per workspace, all API work runs one task at a time, so stacks never race):
// - Folders: a top-level folder named after the workspace and one child folder
//   per configured folder (named `name`, else its path). They are re-created
//   when deleted in Kinema. Every video of a configured folder goes into its
//   Kinema folder, whatever subfolder the file is in.
// - Raw clips: one raw video per file, titled with the file stem.
// - Cuts: a `final_N` file joins the stack named by rules.ts, as the version
//   for N. Kinema numbers versions 1..n by arrival, so when a lower N arrives
//   after a higher one the stack is reordered (PATCH /videos/:id/versions) so
//   that versions follow N (versions the indexer didn't create keep their
//   places). A suffixed file (`final_3_warm`) becomes a variant of version 3,
//   creating version 3 with that variant label if it doesn't exist yet. A bare
//   render arriving in a version that already has labelled variants gets
//   `naming.unlabelledVariant`. When the label it would get is taken in that
//   version by another file (`trailer.mp4` and `trailer_1.mp4` are both
//   version 1), the file's stem is used as its variant label instead.
// - Unchanged content (same sampled fingerprint) is never uploaded twice: a
//   touch, a restart, or a file that comes back after being removed keeps its
//   video. Each linked video is checked with GET /videos/:id once per session;
//   a video deleted in Kinema is created again from the file.
// - A removed file marks its video missing; nothing is deleted in Kinema
//   (videos and comments stay). A missing file that reappears elsewhere with
//   the same fingerprint and the same classification (a move) keeps its video.
// - Changed content at a known path: a ready video's bytes can't be replaced
//   (409 file_exists) and reprocessing would re-read different bytes under the
//   old comments, so the old video is kept as history (reported missing: its
//   bytes are gone) and a new video is made:
//     - a cut becomes a NEW VERSION of its stack, ordered right after the
//       other renders of the same N (a re-render of final_3 lands between
//       final_3 and final_4); other variants of N that are re-rendered later
//       join that new version as variants.
//     - a raw clip becomes a new raw video in the same folder whose
//       description notes which video it replaces.
// - Errors on one file are recorded on that file (files.error), logged, and
//   retried a few times with backoff; they never stop the workspace.

import { realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ApiCaller, LinkedFile, Workspace } from "../types.ts";
import {
	CONFIG_DIR,
	CONFIG_FILE,
	type LoadedWorkspaceConfig,
	loadWorkspaceConfig,
	type WorkspaceConfig,
} from "./config.ts";
import { fingerprintFile } from "./fingerprint.ts";
import { type FileRow, IndexStore, type VideoRow, type WorkspaceFolderRow } from "./index-store.ts";
import { type Classified, classify, contentTypeFor, MAX_VARIANT_LENGTH } from "./rules.ts";
import { type ScannedFile, type ScannerOptions, WorkspaceScanner } from "./scanner.ts";

export type WorkspaceSummary = {
	id: string;
	root: string;
	name: string;
	folderId: string | null;
	folders: { path: string; kind: "raw" | "cut"; folderId: string | null }[];
	videoCount: number;
	missingCount: number;
	pendingCount: number;
	configPath: string;
	configError: string | null;
	watching: boolean;
};

export type LocalVideoInfo = {
	videoId: string;
	workspaceId: string;
	relPath: string;
	absPath: string;
	kind: "raw" | "cut";
	/** Stack identity from the file name (subfolders included); null for raw clips. */
	stack: string | null;
	/** The number from the file name (final_3 -> 3), not Kinema's versionNumber; null for raw clips. */
	version: number | null;
	/** The variant label the video has in Kinema. */
	variant: string | null;
	sizeBytes: number;
	mtimeMs: number;
	/** The file is gone, or its content changed after this video was made from it. */
	missing: boolean;
};

type LogFn = (level: "info" | "warn" | "error", message: string, extra?: unknown) => void;

/** Scanner knobs the indexer passes through (root, config and callbacks are its own). */
export type IndexerScannerOptions = Partial<
	Pick<ScannerOptions, "stabilityMs" | "debounceMs" | "rescanIntervalMs" | "settleIntervalMs" | "watch">
>;

export type WorkspaceIndexerOptions = {
	dataDir: string;
	api: ApiCaller;
	linkUpload(uploadId: string, file: LinkedFile): void | Promise<void>;
	probeSize?(absPath: string): Promise<{ width: number; height: number } | null>;
	log?: LogFn;
	scannerOptions?: IndexerScannerOptions;
	/** First retry delay after a file fails; doubles each time, at most 3 retries. Default 15 s. */
	retryMs?: number;
};

type Session = {
	workspace: Workspace;
	root: string;
	config: WorkspaceConfig;
	loaded: LoadedWorkspaceConfig;
	scanner: WorkspaceScanner | null;
	queue: Promise<void>;
	queued: number;
	drainWaiters: (() => void)[];
	/** Video ids confirmed to exist in Kinema this session. */
	verified: Set<string>;
	retries: Map<string, { attempts: number; timer: NodeJS.Timeout | null }>;
	closed: boolean;
};

const MAX_RETRIES = 3;

class ApiError extends Error {
	readonly status: number;
	readonly code: string | null;
	constructor(method: string, path: string, status: number, data: unknown) {
		const error = (data as { error?: { code?: unknown; message?: unknown } } | null)?.error;
		const code = typeof error?.code === "string" ? error.code : null;
		const detail = typeof error?.message === "string" ? error.message : JSON.stringify(data)?.slice(0, 200);
		super(`${method} ${path} failed: ${status}${code ? ` ${code}` : ""}${detail ? `: ${detail}` : ""}`);
		this.name = "ApiError";
		this.status = status;
		this.code = code;
	}
}

type ApiVideo = { id: string; versionNumber: number; variant: string | null };
type ApiVersionGroup = { versionNumber: number; variants: ApiVideo[] };
type ApiUpload = { uploadId: string; partSizeBytes: number; partCount: number };

const sameLabel = (a: string | null, b: string | null) =>
	a === null || b === null ? a === b : a.toLowerCase() === b.toLowerCase();

export class WorkspaceIndexer {
	private readonly opts: WorkspaceIndexerOptions;
	private readonly store: IndexStore;
	private readonly sessions = new Map<string, Session>();
	private readonly opening = new Map<string, Promise<WorkspaceSummary>>();
	private readonly listeners = new Set<(info: LocalVideoInfo) => void>();
	private disposed = false;

	constructor(opts: WorkspaceIndexerOptions) {
		this.opts = opts;
		this.store = new IndexStore(opts.dataDir);
	}

	// Public API -------------------------------------------------------------------

	/**
	 * Opens (or returns the already open) workspace: loads its config, makes
	 * sure its Kinema folders exist, starts watching and runs the first scan.
	 * Files are indexed in the background as they settle; see whenIdle().
	 */
	open(workspace: Workspace): Promise<WorkspaceSummary> {
		this.assertUsable();
		const open = this.sessions.get(workspace.id);
		if (open) return Promise.resolve(this.summary(workspace.id));
		const inFlight = this.opening.get(workspace.id);
		if (inFlight) return inFlight;
		const opening = this.doOpen(workspace).finally(() => this.opening.delete(workspace.id));
		this.opening.set(workspace.id, opening);
		return opening;
	}

	/** Stops watching. The index and the videos stay (lookups keep working). */
	async close(workspaceId: string): Promise<void> {
		await this.opening.get(workspaceId)?.catch(() => {});
		const s = this.sessions.get(workspaceId);
		if (!s) return;
		s.closed = true;
		for (const retry of s.retries.values()) if (retry.timer) clearTimeout(retry.timer);
		s.retries.clear();
		await s.scanner?.stop();
		await this.drained(s);
		this.sessions.delete(workspaceId);
	}

	/** Every workspace in the index, open or not. */
	list(): WorkspaceSummary[] {
		this.assertUsable();
		return this.store.listWorkspaces().map((ws) => this.summary(ws.id));
	}

	lookupVideo(videoId: string): LocalVideoInfo | null {
		this.assertUsable();
		const video = this.store.getVideo(videoId);
		return video ? this.info(video) : null;
	}

	lookupPath(absPath: string): LocalVideoInfo | null {
		this.assertUsable();
		const candidates = [resolve(absPath)];
		try {
			candidates.push(realpathSync(absPath));
		} catch {
			// A missing file can still be looked up by its path.
		}
		for (const ws of this.store.listWorkspaces()) {
			const roots = [resolve(ws.root)];
			try {
				roots.push(realpathSync(ws.root));
			} catch {
				// The root may be on an unmounted volume.
			}
			for (const candidate of candidates) {
				for (const root of roots) {
					const rel = relative(root, candidate);
					if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
					const file = this.store.getFile(ws.id, rel.split(sep).join("/"));
					const video = file?.videoId ? this.store.getVideo(file.videoId) : null;
					if (video) return this.info(video);
				}
			}
		}
		return null;
	}

	/** Called after every change to a local video: indexed, relinked, missing or back. Returns an unsubscribe. */
	onIndexed(listener: (info: LocalVideoInfo) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/**
	 * Resolves once everything on disk now has been indexed: a rescan finds
	 * nothing new, every file has settled, and the queue is empty. (A file that
	 * keeps growing keeps it waiting.)
	 */
	async whenIdle(workspaceId?: string): Promise<void> {
		if (workspaceId) await this.opening.get(workspaceId)?.catch(() => {});
		else await Promise.all([...this.opening.values()].map((p) => p.catch(() => {})));
		const sessions = workspaceId
			? [this.sessions.get(workspaceId)].filter((s): s is Session => s !== undefined)
			: [...this.sessions.values()];
		await Promise.all(
			sessions.map(async (s) => {
				for (;;) {
					if (s.closed || !s.scanner) return;
					await s.scanner.rescan();
					await s.scanner.idle();
					await this.drained(s);
					if (s.closed || (s.scanner.pendingPaths().length === 0 && s.queued === 0)) return;
				}
			}),
		);
	}

	async closeAll(): Promise<void> {
		await Promise.all([...this.opening.values()].map((p) => p.catch(() => {})));
		await Promise.all([...this.sessions.keys()].map((id) => this.close(id)));
		if (!this.disposed) {
			this.disposed = true;
			this.store.close();
		}
	}

	// Opening ----------------------------------------------------------------------

	private assertUsable() {
		if (this.disposed) throw new Error("The workspace indexer was closed.");
	}

	private log(level: "info" | "warn" | "error", message: string, extra?: unknown) {
		this.opts.log?.(level, message, extra);
	}

	private async doOpen(workspace: Workspace): Promise<WorkspaceSummary> {
		const root = resolve(workspace.root);
		const rootInfo = await stat(root).catch(() => null);
		if (!rootInfo?.isDirectory()) throw new Error(`Workspace folder not found: ${root}`);

		const loaded = await loadWorkspaceConfig(root);
		if (loaded.error) this.log("warn", "workspace.config.invalid", { root, error: loaded.error });
		const s: Session = {
			workspace: { ...workspace, root },
			root,
			config: loaded.config,
			loaded,
			scanner: null,
			queue: Promise.resolve(),
			queued: 0,
			drainWaiters: [],
			verified: new Set(),
			retries: new Map(),
			closed: false,
		};
		await this.ensureFolders(s);

		const known = this.store
			.listFiles(workspace.id)
			.filter((f) => f.videoId !== null && !f.missing)
			.map((f) => f.relPath);
		s.scanner = new WorkspaceScanner({
			root,
			config: s.config,
			known,
			...this.opts.scannerOptions,
			onFiles: (files) => this.enqueueFiles(s, files),
			onRemoved: (relPaths) => this.enqueue(s, () => this.handleRemoved(s, relPaths)),
			log: this.opts.log,
		});
		this.sessions.set(workspace.id, s);
		this.log("info", "workspace.opened", { id: workspace.id, root, configCreated: loaded.created });
		await s.scanner.start();
		return this.summary(workspace.id);
	}

	/**
	 * Makes sure the workspace's top-level folder and one child per configured
	 * folder exist, re-creating any that were deleted in Kinema.
	 */
	private async ensureFolders(s: Session): Promise<void> {
		const previous = this.store.getWorkspace(s.workspace.id);
		let topId = previous?.folderId ?? null;
		if (!topId || !(await this.folderExists(topId))) {
			const { data } = await this.call<{ folder: { id: string } }>("POST", "/folders", {
				name: s.workspace.name.slice(0, 120) || "Workspace",
			});
			topId = data.folder.id;
		}
		const folders: WorkspaceFolderRow[] = [];
		for (const folder of s.config.folders) {
			if (folder.path === "") {
				folders.push({ path: "", kind: folder.kind, folderId: topId });
				continue;
			}
			let folderId = previous?.folders.find((f) => f.path === folder.path)?.folderId ?? null;
			if (!folderId || !(await this.folderExists(folderId))) {
				const { data } = await this.call<{ folder: { id: string } }>("POST", "/folders", {
					name: (folder.name ?? folder.path).slice(0, 120),
					parentId: topId,
				});
				folderId = data.folder.id;
			}
			folders.push({ path: folder.path, kind: folder.kind, folderId });
		}
		// Keep folders of paths no longer configured, so their videos still resolve.
		const kept = (previous?.folders ?? []).filter((f) => !folders.some((g) => g.path === f.path));
		this.store.putWorkspace({
			id: s.workspace.id,
			root: s.root,
			name: s.workspace.name,
			folderId: topId,
			folders: [...folders, ...kept],
		});
	}

	private async folderExists(folderId: string): Promise<boolean> {
		const res = await this.opts.api("GET", `/folders/${encodeURIComponent(folderId)}`);
		if (res.status === 200) return true;
		if (res.status === 404) return false;
		throw new ApiError("GET", `/folders/${folderId}`, res.status, res.data);
	}

	private folderIdFor(s: Session, folderPath: string): string {
		const ws = this.store.getWorkspace(s.workspace.id);
		const folderId = ws?.folders.find((f) => f.path === folderPath)?.folderId;
		if (!folderId) throw new Error(`No Kinema folder for "${folderPath}".`);
		return folderId;
	}

	// Queue ------------------------------------------------------------------------

	private enqueue(s: Session, task: () => Promise<void>) {
		s.queued++;
		s.queue = s.queue
			.then(async () => {
				if (s.closed || this.disposed) return;
				await task();
			})
			.catch((error) => this.log("error", "workspace.index.task_failed", { id: s.workspace.id, error }))
			.finally(() => {
				s.queued--;
				if (s.queued === 0) {
					const waiters = s.drainWaiters;
					s.drainWaiters = [];
					for (const resolve of waiters) resolve();
				}
			});
	}

	private drained(s: Session): Promise<void> {
		if (s.queued === 0) return Promise.resolve();
		return new Promise((resolve) => s.drainWaiters.push(resolve));
	}

	/** Cuts in stack and number order (so a first scan needs no reordering), bare renders before variants. */
	private enqueueFiles(s: Session, files: ScannedFile[]) {
		const items = files.map((file) => ({ file, c: classify(file.relPath, s.config) }));
		items.sort((a, b) => {
			const ka = a.c?.kind === "cut" ? `${a.c.folder}\u0000${a.c.stack}` : `\u0001${a.file.relPath}`;
			const kb = b.c?.kind === "cut" ? `${b.c.folder}\u0000${b.c.stack}` : `\u0001${b.file.relPath}`;
			if (ka !== kb) return ka < kb ? -1 : 1;
			const va = a.c?.version ?? 0;
			const vb = b.c?.version ?? 0;
			if (va !== vb) return va - vb;
			if ((a.c?.variant === null) !== (b.c?.variant === null)) return a.c?.variant === null ? -1 : 1;
			return a.file.relPath < b.file.relPath ? -1 : 1;
		});
		for (const { file } of items) this.enqueue(s, () => this.indexFileSafely(s, file));
	}

	private scheduleRetry(s: Session, relPath: string) {
		const retry = s.retries.get(relPath) ?? { attempts: 0, timer: null };
		if (retry.attempts >= MAX_RETRIES || retry.timer || s.closed) return;
		const delay = (this.opts.retryMs ?? 15_000) * 2 ** retry.attempts;
		retry.attempts++;
		retry.timer = setTimeout(() => {
			retry.timer = null;
			this.enqueue(s, async () => {
				const info = await stat(join(s.root, relPath)).catch(() => null);
				if (!info?.isFile()) return;
				await this.indexFileSafely(s, {
					relPath,
					absPath: join(s.root, relPath),
					size: info.size,
					mtimeMs: info.mtimeMs,
				});
			});
		}, delay);
		retry.timer.unref?.();
		s.retries.set(relPath, retry);
	}

	// Indexing ---------------------------------------------------------------------

	private async indexFileSafely(s: Session, file: ScannedFile) {
		try {
			await this.indexFile(s, file);
			const retry = s.retries.get(file.relPath);
			if (retry && !retry.timer) s.retries.delete(file.relPath);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.log("warn", "workspace.index.file_failed", { id: s.workspace.id, path: file.relPath, error });
			const existing = this.store.getFile(s.workspace.id, file.relPath);
			if (existing) this.store.setFileError(s.workspace.id, file.relPath, message);
			else {
				const c = classify(file.relPath, s.config);
				if (c) this.store.putFile({ ...this.fileFields(s, file, c, null, null), error: message });
			}
			this.scheduleRetry(s, file.relPath);
		}
	}

	private fileFields(
		s: Session,
		file: ScannedFile,
		c: Classified,
		fingerprint: string | null,
		videoId: string | null,
	): Omit<FileRow, "updatedAt"> {
		return {
			workspaceId: s.workspace.id,
			relPath: file.relPath,
			size: file.size,
			mtimeMs: file.mtimeMs,
			fingerprint,
			videoId,
			kind: c.kind,
			folder: c.folder,
			stack: c.stack,
			version: c.version,
			variant: c.variant,
			missing: false,
			error: null,
		};
	}

	private async indexFile(s: Session, file: ScannedFile) {
		const c = classify(file.relPath, s.config);
		if (!c) return;
		// The file may have changed since it settled: the scanner will report it again.
		const now = await stat(file.absPath).catch(() => null);
		if (!now?.isFile() || now.size !== file.size || now.mtimeMs !== file.mtimeMs) return;

		const ws = s.workspace.id;
		const existing = this.store.getFile(ws, file.relPath);
		if (file.size === 0) {
			this.store.putFile({
				...this.fileFields(s, file, c, null, existing?.videoId ?? null),
				missing: existing?.missing ?? false,
				error: "The file is empty.",
			});
			return;
		}

		// Same size and mtime as indexed: trust the stored fingerprint (restarts stay cheap).
		let fingerprint: string;
		if (existing?.fingerprint && existing.size === file.size && existing.mtimeMs === file.mtimeMs) {
			fingerprint = existing.fingerprint;
		} else {
			const fp = await fingerprintFile(file.absPath);
			if (fp.size !== file.size) return;
			fingerprint = fp.fingerprint;
		}

		let previous = existing?.videoId ? this.store.getVideo(existing.videoId) : null;
		if (previous && !(await this.videoExists(s, previous.videoId))) {
			this.log("info", "workspace.index.video_gone", {
				id: ws,
				path: file.relPath,
				videoId: previous.videoId,
			});
			this.store.deleteVideo(previous.videoId);
			previous = null;
		}

		// Unchanged content: a touch, a restart, or a file that came back.
		if (previous && existing?.fingerprint === fingerprint && !previous.retired) {
			const changed = existing.missing || existing.error !== null || !previous.uploaded;
			if (!previous.uploaded) await this.uploadSource(previous, file);
			const current = this.store.getVideo(previous.videoId) ?? previous;
			if (current.mtimeMs !== file.mtimeMs) this.store.putVideo({ ...current, mtimeMs: file.mtimeMs });
			this.store.putFile(this.fileFields(s, file, c, fingerprint, previous.videoId));
			if (changed) this.emit(previous.videoId);
			return;
		}

		// A missing file that moved here.
		if (!previous) {
			const moved = await this.adoptMoved(s, file, c, fingerprint);
			if (moved) return;
		}

		const video =
			c.kind === "raw"
				? await this.createRaw(s, file, c, fingerprint, previous)
				: await this.createCut(s, file, c, fingerprint, previous);
		await this.uploadSource(video, file);
		this.emit(video.videoId);
		if (previous) this.emit(previous.videoId);
	}

	private async adoptMoved(
		s: Session,
		file: ScannedFile,
		c: Classified,
		fingerprint: string,
	): Promise<boolean> {
		for (const old of this.store.missingByFingerprint(s.workspace.id, fingerprint)) {
			if (old.relPath === file.relPath || old.size !== file.size || !old.videoId) continue;
			if (old.kind !== c.kind || old.folder !== c.folder || old.stack !== c.stack) continue;
			if (old.version !== c.version || !sameLabel(old.variant, c.variant)) continue;
			const video = this.store.getVideo(old.videoId);
			if (!video || video.retired || !video.uploaded) continue;
			if (!(await this.videoExists(s, video.videoId))) continue;
			// The old path's reference stays registered with the R2 shim; the bytes are the same.
			this.store.putVideo({ ...video, relPath: file.relPath, mtimeMs: file.mtimeMs });
			this.store.deleteFile(s.workspace.id, old.relPath);
			this.store.putFile(this.fileFields(s, file, c, fingerprint, video.videoId));
			this.log("info", "workspace.index.moved", {
				from: old.relPath,
				to: file.relPath,
				videoId: video.videoId,
			});
			this.emit(video.videoId);
			return true;
		}
		return false;
	}

	private async videoExists(s: Session, videoId: string): Promise<boolean> {
		if (s.verified.has(videoId)) return true;
		const res = await this.opts.api("GET", `/videos/${encodeURIComponent(videoId)}`);
		if (res.status === 200) {
			s.verified.add(videoId);
			return true;
		}
		if (res.status === 404) return false;
		throw new ApiError("GET", `/videos/${videoId}`, res.status, res.data);
	}

	/** Records a new video before its upload, so a crash mid-upload resumes on the same video. */
	private recordVideo(
		s: Session,
		file: ScannedFile,
		c: Classified,
		fingerprint: string,
		video: ApiVideo,
		extra: { generation: number; previous: VideoRow | null },
	): VideoRow {
		const row: VideoRow = {
			videoId: video.id,
			workspaceId: s.workspace.id,
			relPath: file.relPath,
			kind: c.kind,
			folder: c.folder,
			stack: c.stack,
			number: c.version,
			generation: extra.generation,
			variant: video.variant,
			fingerprint,
			size: file.size,
			mtimeMs: file.mtimeMs,
			uploaded: false,
			retired: false,
			createdAt: Date.now(),
		};
		s.verified.add(video.id);
		this.store.putVideo(row);
		if (extra.previous) this.store.putVideo({ ...extra.previous, retired: true });
		this.store.putFile(this.fileFields(s, file, c, fingerprint, video.id));
		return row;
	}

	/** POST /videos into the configured folder, re-creating the folders once if they were deleted. */
	private async createVideo(s: Session, c: Classified, body: Record<string, unknown>): Promise<ApiVideo> {
		const attempt = () =>
			this.opts.api<{ video: ApiVideo }>("POST", "/videos", {
				...body,
				folderId: this.folderIdFor(s, c.folder),
			});
		let res = await attempt();
		if (res.status === 404) {
			await this.ensureFolders(s);
			res = await attempt();
		}
		if (res.status !== 201) throw new ApiError("POST", "/videos", res.status, res.data);
		return res.data.video;
	}

	private async createRaw(
		s: Session,
		file: ScannedFile,
		c: Classified,
		fingerprint: string,
		previous: VideoRow | null,
	): Promise<VideoRow> {
		const video = await this.createVideo(s, c, {
			kind: "raw",
			title: c.title,
			...(previous
				? {
						description: `Replaces ${previous.videoId}: ${file.relPath} changed on disk (${new Date(file.mtimeMs).toISOString()}).`,
					}
				: {}),
		});
		return this.recordVideo(s, file, c, fingerprint, video, { generation: 0, previous });
	}

	private async createCut(
		s: Session,
		file: ScannedFile,
		c: Classified,
		fingerprint: string,
		previous: VideoRow | null,
	): Promise<VideoRow> {
		const stack = c.stack ?? c.title;
		const number = c.version ?? 1;
		const stackVideos = this.store.stackVideos(s.workspace.id, c.folder, stack);
		const sameNumber = stackVideos.filter((v) => v.number === number);
		const latestGen = sameNumber.reduce((max, v) => Math.max(max, v.generation), -1);
		let group = sameNumber.filter((v) => v.generation === latestGen);

		// Drop members deleted in Kinema.
		const live: VideoRow[] = [];
		for (const v of group) {
			if (await this.videoExists(s, v.videoId)) live.push(v);
			else this.store.deleteVideo(v.videoId);
		}
		group = live;

		const rerender = previous !== null && group.some((v) => v.videoId === previous.videoId);
		if (group.length > 0 && !rerender) {
			// A variant of the existing version.
			const taken = (label: string | null) => group.some((v) => sameLabel(v.variant, label));
			let label = c.variant;
			if (label === null && group.some((v) => v.variant !== null)) label = s.config.naming.unlabelledVariant;
			if (label === null || taken(label)) label = c.title.slice(0, MAX_VARIANT_LENGTH);
			const anchor = group[0] as VideoRow;
			const video = await this.createVariant(anchor.videoId, label, c.title);
			return this.recordVideo(s, file, c, fingerprint, video, { generation: latestGen, previous });
		}

		// A new version: the first of its stack, or on top of it (then reordered into place).
		const generation = latestGen + 1;
		const anchor = await this.liveStackVideo(s, stack, c.folder);
		let video: ApiVideo;
		if (!anchor) {
			video = await this.createVideo(s, c, {
				kind: "cut",
				title: c.title,
				...(c.variant ? { variant: c.variant } : {}),
			});
		} else {
			const path = `/videos/${encodeURIComponent(anchor)}/versions`;
			const res = await this.opts.api<{ video: ApiVideo }>("POST", path, {
				title: c.title,
				...(c.variant ? { variant: c.variant } : {}),
			});
			if (res.status !== 201) throw new ApiError("POST", path, res.status, res.data);
			video = res.data.video;
		}
		const row = this.recordVideo(s, file, c, fingerprint, video, { generation, previous });
		if (anchor) await this.reorderStack(s, stack, c.folder, row.videoId);
		return row;
	}

	private async createVariant(anchorId: string, label: string, title: string): Promise<ApiVideo> {
		const path = `/videos/${encodeURIComponent(anchorId)}/variants`;
		let res = await this.opts.api<{ video: ApiVideo }>("POST", path, { variant: label, title });
		if (res.status === 409 && label !== title.slice(0, MAX_VARIANT_LENGTH)) {
			// The label is taken by a variant the index doesn't know: fall back to the file's stem.
			res = await this.opts.api<{ video: ApiVideo }>("POST", path, {
				variant: title.slice(0, MAX_VARIANT_LENGTH),
				title,
			});
		}
		if (res.status !== 201) throw new ApiError("POST", path, res.status, res.data);
		return res.data.video;
	}

	/** Any video of the stack that still exists in Kinema (newest first), or null. */
	private async liveStackVideo(s: Session, stack: string, folder: string): Promise<string | null> {
		const videos = this.store.stackVideos(s.workspace.id, folder, stack).reverse();
		for (const v of videos) {
			if (await this.videoExists(s, v.videoId)) return v.videoId;
			this.store.deleteVideo(v.videoId);
		}
		return null;
	}

	/**
	 * Renumbers the stack so the versions the indexer made follow their file
	 * numbers (then re-render generations). Versions it didn't make keep their
	 * positions; only the slots held by indexed versions are re-sorted.
	 */
	private async reorderStack(s: Session, stack: string, folder: string, anyVideoId: string) {
		const keys = new Map<string, [number, number]>();
		for (const v of this.store.stackVideos(s.workspace.id, folder, stack)) {
			keys.set(v.videoId, [v.number ?? 1, v.generation]);
		}
		const path = `/videos/${encodeURIComponent(anyVideoId)}/versions`;
		for (let attempt = 0; attempt < 3; attempt++) {
			const list = await this.call<{ data: ApiVersionGroup[] }>("GET", path);
			const groups = list.data.data;
			const keyOf = (g: ApiVersionGroup) => {
				for (const v of g.variants) {
					const key = keys.get(v.id);
					if (key) return key;
				}
				return null;
			};
			const slots = groups.map((g, i) => ({ g, i, key: keyOf(g) })).filter((x) => x.key !== null);
			const sorted = [...slots].sort((a, b) => {
				const [an, ag] = a.key as [number, number];
				const [bn, bg] = b.key as [number, number];
				return an - bn || ag - bg || a.i - b.i;
			});
			if (sorted.every((x, i) => x === slots[i])) return;
			const order = groups.slice();
			slots.forEach((slot, i) => {
				order[slot.i] = (sorted[i] as (typeof sorted)[number]).g;
			});
			const ids = order.map((g) => g.variants[0]?.id).filter((id): id is string => id !== undefined);
			const res = await this.opts.api("PATCH", path, { order: ids });
			if (res.status === 200) {
				this.log("info", "workspace.index.stack_reordered", { stack, folder });
				return;
			}
			if (res.status !== 409) throw new ApiError("PATCH", path, res.status, res.data);
		}
		throw new Error(`The stack "${stack}" kept changing while reordering it.`);
	}

	/** Links the file on disk as the video's source: start, linkUpload, list parts, complete. */
	private async uploadSource(video: VideoRow, file: ScannedFile) {
		const id = encodeURIComponent(video.videoId);
		let size: { width: number; height: number } | null = null;
		if (this.opts.probeSize) {
			try {
				size = await this.opts.probeSize(file.absPath);
			} catch (error) {
				this.log("warn", "workspace.index.probe_failed", { path: file.relPath, error });
			}
		}
		const dims =
			size && [size.width, size.height].every((n) => Number.isInteger(n) && n > 0 && n <= 16_384)
				? { width: size.width, height: size.height }
				: {};
		const start = await this.opts.api<{ upload: ApiUpload }>("POST", `/videos/${id}/files/source/uploads`, {
			filename: basename(file.absPath),
			contentType: contentTypeFor(file.relPath),
			sizeBytes: file.size,
			...dims,
		});
		if (start.status !== 409) {
			if (start.status !== 201) {
				throw new ApiError("POST", `/videos/${video.videoId}/files/source/uploads`, start.status, start.data);
			}
			const { uploadId, partSizeBytes } = start.data.upload;
			await this.opts.linkUpload(uploadId, { path: file.absPath, sizeBytes: file.size, partSizeBytes });
			const upload = encodeURIComponent(uploadId);
			const parts = await this.call<{ data: { partNumber: number; etag: string }[] }>(
				"GET",
				`/uploads/${upload}/parts`,
			);
			await this.call("POST", `/uploads/${upload}/complete`, {
				parts: parts.data.data.map(({ partNumber, etag }) => ({ partNumber, etag })),
			});
		}
		// 409 file_exists: the source was linked before (e.g. a crash after completing).
		this.store.putVideo({ ...video, uploaded: true });
		this.log("info", "workspace.index.linked", { path: file.relPath, videoId: video.videoId });
	}

	private async call<T>(method: "GET" | "POST" | "PATCH", path: string, body?: unknown) {
		const res = await this.opts.api<T>(method, path, body);
		if (res.status < 200 || res.status >= 300) throw new ApiError(method, path, res.status, res.data);
		return res;
	}

	// Removal ----------------------------------------------------------------------

	private async handleRemoved(s: Session, relPaths: string[]) {
		for (const relPath of relPaths) {
			const file = this.store.getFile(s.workspace.id, relPath);
			if (!file) continue;
			const retry = s.retries.get(relPath);
			if (retry?.timer) clearTimeout(retry.timer);
			s.retries.delete(relPath);
			if (!file.videoId) {
				this.store.deleteFile(s.workspace.id, relPath);
				continue;
			}
			if (file.missing) continue;
			this.store.setFileMissing(s.workspace.id, relPath, true);
			this.log("info", "workspace.index.missing", { path: relPath, videoId: file.videoId });
			this.emit(file.videoId);
		}
	}

	// Views ------------------------------------------------------------------------

	private info(video: VideoRow): LocalVideoInfo | null {
		const ws = this.store.getWorkspace(video.workspaceId);
		if (!ws) return null;
		const file = this.store.getFile(video.workspaceId, video.relPath);
		return {
			videoId: video.videoId,
			workspaceId: video.workspaceId,
			relPath: video.relPath,
			absPath: join(ws.root, ...video.relPath.split("/")),
			kind: video.kind,
			stack: video.stack,
			version: video.number,
			variant: video.variant,
			sizeBytes: video.size,
			mtimeMs: video.mtimeMs,
			missing: video.retired || !file || file.videoId !== video.videoId || file.missing,
		};
	}

	private emit(videoId: string) {
		const video = this.store.getVideo(videoId);
		const info = video ? this.info(video) : null;
		if (!info) return;
		for (const listener of this.listeners) {
			try {
				listener(info);
			} catch (error) {
				this.log("error", "workspace.index.listener_failed", { error });
			}
		}
	}

	private summary(workspaceId: string): WorkspaceSummary {
		const ws = this.store.getWorkspace(workspaceId);
		const s = this.sessions.get(workspaceId);
		const root = s?.root ?? ws?.root ?? "";
		const configured = s?.config.folders;
		const folders = (ws?.folders ?? [])
			.filter((f) => !configured || configured.some((c) => c.path === f.path))
			.map((f) => ({ path: f.path, kind: f.kind, folderId: f.folderId }));
		return {
			id: workspaceId,
			root,
			name: ws?.name ?? s?.workspace.name ?? "",
			folderId: ws?.folderId ?? null,
			folders,
			videoCount: this.store.countVideos(workspaceId),
			missingCount: this.store.countMissing(workspaceId),
			pendingCount: s ? (s.scanner?.pendingPaths().length ?? 0) + s.queued : 0,
			configPath: s?.loaded.path ?? join(root, CONFIG_DIR, CONFIG_FILE),
			configError: s?.loaded.error ?? null,
			watching: s !== undefined && !s.closed,
		};
	}
}
