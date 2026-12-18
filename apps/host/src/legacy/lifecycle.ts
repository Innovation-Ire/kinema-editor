import { randomUUID } from "node:crypto";
import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { DEFAULT_WORKSPACE_CONFIG, type WorkspaceConfig } from "../../../desktop/src/host/watcher/config.ts";
import { classify, contentTypeFor, isIgnoredDir } from "../../../desktop/src/host/watcher/rules.ts";
import { MediaError, type MediaRecord } from "../media/contracts.ts";
import { fingerprint, openContained, within } from "../media/files.ts";
import { probeMedia } from "../media/process.ts";
import { MediaService, serveFile, validateDeclaration, validateSignature } from "../media/service.ts";
import type { Pool } from "../db/pool.ts";
import { PostgresWatcherIndex } from "./watcher.ts";
import { maintainLegacyStores } from "./maintenance.ts";
import type { PostgresObjectStore } from "./objects.ts";

/** Use this MediaService for hosts that enable indexing in place. No source files are written. */
export class IndexedMediaService<Context> extends MediaService<Context> {
	async indexFile(
		context: Context,
		projectId: string,
		path: string,
		contentType: string,
		signal?: AbortSignal,
	): Promise<MediaRecord> {
		await this.options.authorize(context, projectId, "import");
		validateDeclaration(basename(path), contentType);
		const canonical = await realpath(path);
		const handle = await openContained(canonical, this.options.importRoots);
		try {
			const size = (await handle.stat()).size;
			if (size > this.maxFileBytes) throw new MediaError("size_limit", "Media exceeds the import limit.");
			const bytes = Buffer.alloc(32);
			const read = await handle.read(bytes, 0, 32, 0);
			validateSignature(bytes.subarray(0, read.bytesRead), contentType);
			const hash = await fingerprint(handle);
			signal?.throwIfAborted();
			const probe = await probeMedia(this.options.run, canonical, signal);
			const video = probe.streams.find((s) => s.kind === "video"),
				audio = probe.streams.find((s) => s.kind === "audio");
			if ((contentType.startsWith("video/") && !video) || (contentType.startsWith("audio/") && !audio))
				throw new MediaError("invalid_streams", "Media streams do not match the declared type.");
			const verify = await openContained(path, this.options.importRoots);
			try {
				if ((await fingerprint(verify)) !== hash)
					throw new MediaError("changed_media", "Source changed during inspection.");
			} finally {
				await verify.close();
			}
			signal?.throwIfAborted();
			await this.options.authorize(context, projectId, "import");
			const id = randomUUID(),
				rate = video?.rate ?? { numerator: audio?.sampleRate ?? 48000, denominator: 1 };
			const saved = await this.options.repository.put({
				id,
				projectId,
				path: canonical,
				filename: basename(path),
				contentType,
				size,
				fingerprint: hash,
				probe,
				descriptor: {
					id,
					filename: basename(path),
					fingerprint: hash,
					frameRate: rate,
					durationFrames:
						video?.frameCount ??
						Math.floor(
							((video?.duration ?? audio?.duration ?? probe.duration) * rate.numerator) / rate.denominator +
								1e-6,
						),
					hasVideo: !!video,
					hasAudio: !!audio,
					variableFrameRate: probe.variableFrameRate,
					sourceTimecode: probe.sourceTimecode,
				},
			});
			if (saved.path !== canonical) {
				try {
					return await this.resolve(context, projectId, saved.id, hash);
				} catch (error) {
					if (
						!(error instanceof MediaError && error.code === "changed_media") &&
						(error as NodeJS.ErrnoException).code !== "ENOENT"
					)
						throw error;
				}
				// A verified move keeps identity; never replace the fingerprint of a saved source.
				await this.options.repository.relink(projectId, saved.id, canonical);
				return { ...saved, path: canonical };
			}
			return saved;
		} finally {
			await handle.close();
		}
	}
	override async original(context: Context, projectId: string, id: string, request: Request) {
		await this.options.authorize(context, projectId, "download");
		const record = await this.resolve(context, projectId, id);
		return serveFile(request, record.path, record.contentType, [
			join(this.root, "originals"),
			...this.options.importRoots,
		]);
	}

	override async resolve(
		context: Context,
		projectId: string,
		id: string,
		expectedFingerprint?: string,
	): Promise<MediaRecord> {
		await this.options.authorize(context, projectId, "read");
		const record = await this.options.repository.get(projectId, id);
		if (!record) throw new MediaError("not_found", "Media not found.");
		if (expectedFingerprint && expectedFingerprint !== record.fingerprint)
			throw new MediaError("changed_media", "Revision fingerprint does not match media.");
		const handle = await openContained(record.path, [
			join(this.root, "originals"),
			...this.options.importRoots,
		]);
		try {
			if ((await handle.stat()).size !== record.size || (await fingerprint(handle)) !== record.fingerprint)
				throw new MediaError("changed_media", "Original changed; verified relinking is required.");
		} finally {
			await handle.close();
		}
		return record;
	}
}
export type WatchRoot = {
	id: string;
	projectId: string;
	path: string;
	name?: string;
	config?: WorkspaceConfig;
};
export type LifecycleOptions<Context> = {
	pool: Pool;
	media: IndexedMediaService<Context>;
	context: Context;
	roots: readonly WatchRoot[];
	objects?: PostgresObjectStore;
	scanIntervalMs?: number;
	maintenanceIntervalMs?: number;
	maxEntries?: number;
	onError?: (error: unknown) => void;
};
export type ScanResult = { indexed: number; missing: number; errors: number; busy: boolean };

/** Polling avoids platform-specific watcher loss. Missing detection runs only after a complete traversal. */
export class LegacyLifecycle<Context> {
	private readonly index: PostgresWatcherIndex;
	private readonly options: LifecycleOptions<Context>;
	private active: Promise<ScanResult> | undefined;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private controller = new AbortController();
	private running = false;
	private stopping = false;
	private lastMaintenance = 0;
	private readonly observed = new Map<string, { size: number; mtime: number; since: number }>();
	constructor(options: LifecycleOptions<Context>) {
		this.options = { ...options, roots: structuredClone(options.roots) };
		this.index = new PostgresWatcherIndex(options.pool);
		for (const value of [
			options.scanIntervalMs ?? 5000,
			options.maintenanceIntervalMs ?? 3600000,
			options.maxEntries ?? 100000,
		])
			if (!Number.isSafeInteger(value) || value < 1)
				throw new Error("Lifecycle limits must be positive integers");
		if (new Set(options.roots.map((r) => r.id)).size !== options.roots.length)
			throw new Error("Duplicate watcher root id");
	}
	scan(): Promise<ScanResult> {
		if (this.stopping) return Promise.reject(new Error("Watcher is stopped"));
		if (this.active) return this.active;
		this.active = this.perform().finally(() => {
			this.active = undefined;
		});
		return this.active;
	}
	async start(): Promise<void> {
		if (this.running) return;
		if (this.stopping) throw new Error("Watcher is stopped");
		this.running = true;
		try {
			await this.scan();
		} catch (error) {
			this.running = false;
			throw error;
		}
		this.schedule();
	}
	private schedule() {
		if (!this.running) return;
		this.timer = setTimeout(() => {
			void this.scan()
				.catch((error) => this.options.onError?.(error))
				.finally(() => this.schedule());
		}, this.options.scanIntervalMs ?? 5000);
		this.timer.unref();
	}
	async stop(): Promise<void> {
		this.stopping = true;
		this.running = false;
		clearTimeout(this.timer);
		this.controller.abort();
		await this.active?.catch(() => {});
	}
	private async perform(): Promise<ScanResult> {
		const { pool, media, context } = this.options,
			signal = this.controller.signal;
		const result: ScanResult = { indexed: 0, missing: 0, errors: 0, busy: false };
		const lock = await pool.connect();
		let locked = false;
		try {
			locked = Boolean(
				(await lock.query("SELECT pg_try_advisory_lock(1381191256) AS locked")).rows[0]?.locked,
			);
			if (!locked) return { ...result, busy: true };
			for (const root of this.options.roots) {
				signal.throwIfAborted();
				await media.options.authorize(context, root.projectId, "import");
				const config = root.config ?? {
					...DEFAULT_WORKSPACE_CONFIG,
					folders: [{ path: "", kind: "raw" as const }],
				};
				const existing = await this.index.getWorkspace(root.id);
				const approved = media.options.importRoots.map((p) => resolve(p));
				if (!approved.includes(resolve(root.path)))
					throw new MediaError("outside_root", "Watcher root must be an explicitly configured media root.");
				let canonical: string;
				try {
					canonical = await realpath(root.path);
					if (canonical !== resolve(root.path))
						throw new MediaError("outside_root", "Watcher roots cannot contain symlinks.");
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "ENOENT" && existing?.root === resolve(root.path)) {
						for (const file of await this.index.listFiles(root.id)) {
							await this.index.setFileMissing(root.id, file.relPath, true);
							result.missing++;
						}
						continue;
					}
					throw error;
				}
				if (existing && (existing.root !== canonical || existing.folderId !== root.projectId))
					throw new Error("Watcher identity cannot be rebound to another root or project");
				await this.index.putWorkspace({
					id: root.id,
					root: canonical,
					name: root.name ?? basename(canonical),
					folderId: root.projectId,
					folders: [],
				});
				const seen = new Set<string>();
				let entries = 0;
				const walk = async (dir: string, relative: string): Promise<void> => {
					signal.throwIfAborted();
					if (relative.split("/").length > 64)
						throw new Error("Watcher depth limit exceeded; missing detection deferred");
					const real = await realpath(dir);
					if (!within(canonical, real) || real !== dir)
						throw new MediaError("outside_root", "Watcher directory changed.");
					for (const entry of await readdir(dir, { withFileTypes: true })) {
						signal.throwIfAborted();
						if (++entries > (this.options.maxEntries ?? 100000))
							throw new Error("Watcher entry limit exceeded; missing detection deferred");
						const rel = relative ? `${relative}/${entry.name}` : entry.name,
							path = join(dir, entry.name);
						if (entry.isSymbolicLink()) continue;
						if (entry.isDirectory()) {
							if (!isIgnoredDir(rel, config)) await walk(path, rel);
							continue;
						}
						if (!entry.isFile()) continue;
						const classified = classify(rel, config);
						if (!classified) continue;
						seen.add(rel);
						const before = await lstat(path);
						if (!before.isFile() || before.isSymbolicLink()) continue;
						const key = `${root.id}:${rel}`,
							observation = this.observed.get(key),
							now = Date.now();
						if (!observation || observation.size !== before.size || observation.mtime !== before.mtimeMs)
							this.observed.set(key, { size: before.size, mtime: before.mtimeMs, since: now });
						if (now - this.observed.get(key)!.since < config.stabilityMs) continue;
						const old = await this.index.getFile(root.id, rel);
						if (!old)
							await this.index.putFile({
								workspaceId: root.id,
								relPath: rel,
								size: before.size,
								mtimeMs: before.mtimeMs,
								fingerprint: null,
								videoId: null,
								kind: classified.kind,
								folder: classified.folder,
								stack: classified.stack,
								version: classified.version,
								variant: classified.variant,
								missing: false,
								error: null,
							});
						try {
							const handle = await openContained(path, [canonical]);
							let hash: string;
							try {
								hash = await fingerprint(handle);
							} finally {
								await handle.close();
							}
							if (old?.fingerprint === hash && old.videoId) {
								const saved = await this.index.getVideo(old.videoId);
								if (saved?.fingerprint === hash) {
									await media.resolve(context, root.projectId, old.videoId, hash);
									await this.index.setFileMissing(root.id, rel, false);
									await this.index.setFileError(root.id, rel, null);
									continue;
								}
							}
							const record = await media.indexFile(
								context,
								root.projectId,
								path,
								contentTypeFor(rel),
								signal,
							);
							if (old?.videoId && old.fingerprint !== record.fingerprint) {
								const retired = await this.index.getVideo(old.videoId);
								if (retired) await this.index.putVideo({ ...retired, retired: true });
							}
							await this.index.putVideo({
								videoId: record.id,
								workspaceId: root.id,
								relPath: rel,
								kind: classified.kind,
								folder: classified.folder,
								stack: classified.stack,
								number: classified.version,
								generation:
									old?.fingerprint && old.fingerprint !== record.fingerprint
										? ((await this.index.getVideo(old.videoId ?? ""))?.generation ?? 0) + 1
										: 0,
								variant: classified.variant,
								fingerprint: record.fingerprint,
								size: record.size,
								mtimeMs: before.mtimeMs,
								uploaded: true,
								retired: false,
								createdAt: Date.now(),
							});
							await this.index.putFile({
								workspaceId: root.id,
								relPath: rel,
								size: record.size,
								mtimeMs: before.mtimeMs,
								fingerprint: record.fingerprint,
								videoId: record.id,
								kind: classified.kind,
								folder: classified.folder,
								stack: classified.stack,
								version: classified.version,
								variant: classified.variant,
								missing: false,
								error: null,
							});
							result.indexed++;
						} catch (error) {
							signal.throwIfAborted();
							result.errors++;
							await this.index.setFileError(
								root.id,
								rel,
								error instanceof Error ? error.message : "Indexing failed",
							);
							this.options.onError?.(error);
						}
					}
				};
				await walk(canonical, "");
				for (const file of await this.index.listFiles(root.id))
					if (!seen.has(file.relPath)) {
						await this.index.setFileMissing(root.id, file.relPath, true);
						result.missing++;
					}
			}
			signal.throwIfAborted();
			if (Date.now() - this.lastMaintenance >= (this.options.maintenanceIntervalMs ?? 3600000)) {
				await maintainLegacyStores(pool, this.options.objects);
				this.lastMaintenance = Date.now();
			}
			return result;
		} finally {
			try {
				if (locked) await lock.query("SELECT pg_advisory_unlock(1381191256)");
			} finally {
				lock.release();
			}
		}
	}
}
