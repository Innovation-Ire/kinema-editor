import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { MediaError, type MediaRecord } from "../media/contracts.ts";
import { copyHandle, fingerprint, openContained, privateDirectory, safeId } from "../media/files.ts";
import { FFMPEG_BASE, INPUT_SECURITY, ProcessPool, probeMedia } from "../media/process.ts";
import type { MediaService } from "../media/service.ts";
import { compileRender, type RenderPlan, rateValue, type SequenceDocument } from "./compiler.ts";
import { renderGraphics } from "./graphics.ts";

export type RevisionInput = { projectId: string; revisionId: string; document: SequenceDocument };
export type Artifact = {
	version: 1;
	projectId: string;
	revisionId: string;
	documentHash: string;
	kind: "mp4" | "otio" | "portable";
	path: string;
	fingerprint: string;
	bytes: number;
	validation: { decoded: boolean; frames?: number; cutFrames?: number[]; audio?: boolean };
};
export type MediaReference = { mediaId: string; targetUrl: string };
export type RenderServiceOptions<Context> = {
	root: string;
	media: MediaService<Context>;
	/** Adapt shared/editor validation here; throw on invalid or unsupported edit decisions. */
	validate(document: SequenceDocument, media: readonly MediaRecord[]): void;
	/** Adapt the shared core OTIO writer; this runtime never writes a second timeline model. */
	writeOtio(
		document: SequenceDocument,
		media: readonly MediaRecord[],
		references: readonly MediaReference[],
	): string;
	maxPortableBytes?: number;
	concurrency?: number;
};
export class RenderService<Context> {
	readonly root: string;
	private readonly pool: ProcessPool;
	constructor(private readonly options: RenderServiceOptions<Context>) {
		this.root = resolve(options.root);
		this.pool = new ProcessPool(options.concurrency ?? 1, 16);
	}
	private async authorize(context: Context, input: RevisionInput, action: "render" | "export") {
		safeId(input.projectId);
		safeId(input.revisionId);
		await this.options.media.options.authorize(context, input.projectId, action);
	}
	private async sources(
		context: Context,
		input: RevisionInput,
		download = false,
	): Promise<Map<string, MediaRecord>> {
		const media = new Map<string, MediaRecord>();
		for (const clip of input.document.clips) {
			if (download) await this.options.media.options.authorize(context, input.projectId, "download");
			const existing = media.get(clip.mediaId);
			if (existing && existing.fingerprint !== clip.fingerprint)
				throw new MediaError("changed_media", "One asset has inconsistent revision fingerprints.");
			if (!existing)
				media.set(
					clip.mediaId,
					await this.options.media.resolve(context, input.projectId, clip.mediaId, clip.fingerprint),
				);
		}
		this.options.validate(input.document, [...media.values()]);
		return media;
	}
	private hash(document: SequenceDocument): string {
		return createHash("sha256").update(JSON.stringify(document)).digest("hex");
	}
	private async directory(input: RevisionInput): Promise<string> {
		await privateDirectory(this.root);
		return privateDirectory(join(this.root, safeId(input.projectId), safeId(input.revisionId)));
	}
	private async existing(
		directory: string,
		documentHash: string,
		kind: Artifact["kind"],
	): Promise<Artifact | null> {
		let raw: string;
		try {
			raw = await readFile(join(directory, "artifact.json"), "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw error;
		}
		const artifact = JSON.parse(raw) as Artifact;
		if (artifact.documentHash !== documentHash || artifact.kind !== kind)
			throw new MediaError(
				"revision_conflict",
				"Immutable revision artifact belongs to different edit decisions.",
			);
		const handle = await openContained(artifact.path, [directory]);
		try {
			if ((await fingerprint(handle)) !== artifact.fingerprint)
				throw new MediaError("changed_artifact", "Published artifact changed.");
		} finally {
			await handle.close();
		}
		if (kind === "portable") {
			const entries = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8")) as {
				media: { path: string; checksum: string }[];
			};
			for (const entry of entries.media) {
				const source = await openContained(join(directory, entry.path), [directory]);
				try {
					if ((await fingerprint(source)) !== entry.checksum)
						throw new MediaError("changed_artifact", "Packaged original changed.");
				} finally {
					await source.close();
				}
			}
		}
		return artifact;
	}
	async render(
		context: Context,
		revision: RevisionInput,
		options: {
			signal?: AbortSignal;
			onStage?: (stage: string, tool: string) => Promise<void>;
			onProgress?: (fraction: number) => void;
		} = {},
	): Promise<Artifact> {
		// Capture the requested revision before any asynchronous work; newer edits cannot mutate it.
		const input = structuredClone(revision);
		await this.authorize(context, input, "render");
		return this.pool.run(async () => {
			const media = await this.sources(context, input);
			const base = await this.directory(input);
			const destination = join(base, "mp4");
			const hash = this.hash(input.document);
			const existing = await this.existing(destination, hash, "mp4");
			if (existing) return existing;
			const temporary = join(base, `.render-${randomUUID()}`);
			await mkdir(temporary, { mode: 0o700 });
			try {
				const output = join(temporary, "cut.mp4");
				const plan = compileRender(input.document, media, output);
				if (input.document.graphics?.length) {
					await options.onStage?.("Compositing graphics", "graphics.render");
					await renderGraphics(input.document, temporary, options.signal);
				}
				await options.onStage?.("Rendering video", "ffmpeg");
				await this.options.media.options.run("ffmpeg", plan.args, {
					signal: options.signal,
					timeoutMs: Math.max(120_000, plan.seconds * 20_000),
					onProgress: (seconds) => options.onProgress?.(Math.min(0.95, (seconds / plan.seconds) * 0.95)),
				});
				await options.onStage?.("Checking playback", "ffmpeg");
				await this.validateOutput(input.document, output, plan, options.signal);
				for (const index of (input.document.graphics ?? []).keys())
					await rm(join(temporary, `graphic-${index}.png`));
				options.signal?.throwIfAborted();
				await this.authorize(context, input, "render");
				// Recheck immutable source bytes before declaring a successful revision artifact.
				await this.sources(context, input);
				const file = await openContained(output, [temporary]);
				let checksum: string;
				let bytes: number;
				try {
					checksum = await fingerprint(file);
					bytes = (await file.stat()).size;
				} finally {
					await file.close();
				}
				const artifact: Artifact = {
					version: 1,
					projectId: input.projectId,
					revisionId: input.revisionId,
					documentHash: hash,
					kind: "mp4",
					path: join(destination, "cut.mp4"),
					fingerprint: checksum,
					bytes,
					validation: { decoded: true, frames: plan.frames, cutFrames: plan.cutFrames, audio: plan.hasAudio },
				};
				await writeFile(join(temporary, "artifact.json"), JSON.stringify(artifact), {
					mode: 0o600,
					flag: "wx",
				});
				const published = await this.promote(temporary, destination, artifact);
				options.onProgress?.(1);
				return published;
			} finally {
				await rm(temporary, { recursive: true, force: true });
			}
		}, options.signal);
	}
	private async validateOutput(
		document: SequenceDocument,
		output: string,
		plan: RenderPlan,
		signal?: AbortSignal,
	): Promise<void> {
		const run = this.options.media.options.run;
		const probe = await probeMedia(run, output, signal);
		const video = probe.streams.find((s) => s.kind === "video");
		const audio = probe.streams.find((s) => s.kind === "audio");
		const tolerance = 1 / rateValue(document.frameRate);
		if (
			!video ||
			video.width !== document.width ||
			video.height !== document.height ||
			video.codec !== "h264" ||
			!video.rate ||
			Math.abs(rateValue(video.rate) - rateValue(document.frameRate)) > 1e-8 ||
			Math.abs(probe.duration - plan.seconds) > tolerance + 0.05 ||
			!!audio !== plan.hasAudio
		)
			throw new MediaError(
				"render_validation",
				"Rendered dimensions, duration, rate or streams do not match the revision.",
			);
		if (
			Math.abs(video.startTime ?? 0) > tolerance ||
			(audio &&
				(audio.sampleRate !== document.sampleRate ||
					Math.abs(audio.startTime ?? 0) > 1 / document.sampleRate ||
					Math.abs((audio.duration ?? probe.duration) - plan.seconds) >
						Math.max(tolerance, 2048 / document.sampleRate)))
		)
			throw new MediaError("render_sync", "Rendered audio/video timing differs from the revision.");
		await run(
			"ffmpeg",
			[...FFMPEG_BASE, ...INPUT_SECURITY, "-i", output, "-map", "0:v:0", "-map", "0:a:0?", "-f", "null", "-"],
			{ signal, timeoutMs: Math.max(120_000, plan.seconds * 10_000) },
		);
		const counts = JSON.parse(
			await run(
				"ffprobe",
				[
					"-v",
					"error",
					...INPUT_SECURITY,
					"-select_streams",
					"v:0",
					"-count_frames",
					"-show_entries",
					"stream=nb_read_frames",
					"-of",
					"json",
					output,
				],
				{ signal, timeoutMs: Math.max(120_000, plan.seconds * 10_000) },
			),
		);
		if (Number(counts.streams?.[0]?.nb_read_frames) !== plan.frames)
			throw new MediaError("render_frames", "Decoded frame count does not match the revision.");
		if (plan.cutFrames.length) {
			const selection = plan.cutFrames.map((frame) => `eq(n\\,${frame})`).join("+");
			const checksums = await run(
				"ffmpeg",
				[
					...FFMPEG_BASE,
					...INPUT_SECURITY,
					"-i",
					output,
					"-vf",
					`select='${selection}'`,
					"-fps_mode",
					"passthrough",
					"-an",
					"-f",
					"framemd5",
					"-",
				],
				{ signal, timeoutMs: Math.max(120_000, plan.seconds * 10_000) },
			);
			const decoded = checksums.split("\n").filter((line) => line.trim() && !line.startsWith("#"));
			if (
				decoded.length !== plan.cutFrames.length ||
				decoded.some((line) => !/,[ ]*[a-f0-9]{32}\s*$/.test(line))
			)
				throw new MediaError("render_cuts", "Frames around cuts could not be decoded.");
		}
	}
	async estimatePortable(
		context: Context,
		revision: RevisionInput,
	): Promise<{ bytes: number; originals: number; includesUnusedFootage: true }> {
		const input = structuredClone(revision);
		await this.authorize(context, input, "export");
		const media = await this.sources(context, input, true);
		const unique = new Map([...media.values()].map((record) => [record.fingerprint, record.size]));
		return {
			bytes: [...unique.values()].reduce((sum, size) => sum + size, 0),
			originals: unique.size,
			includesUnusedFootage: true,
		};
	}
	async exportTimeline(
		context: Context,
		revision: RevisionInput,
		options: { portable: boolean; signal?: AbortSignal; onProgress?: (fraction: number) => void },
	): Promise<Artifact> {
		const input = structuredClone(revision);
		await this.authorize(context, input, "export");
		return this.pool.run(async () => {
			const media = await this.sources(context, input, options.portable);
			// Apply the same timing and feature preflight without executing a renderer.
			compileRender(input.document, media, "preflight.mp4");
			const hash = this.hash(input.document);
			const kind = options.portable ? "portable" : "otio";
			const base = await this.directory(input);
			const destination = join(base, kind);
			const existing = await this.existing(destination, hash, kind);
			if (existing) return existing;
			const unique = new Map([...media.values()].map((record) => [record.fingerprint, record]));
			const bytes = [...unique.values()].reduce((sum, record) => sum + record.size, 0);
			if (options.portable && bytes > (this.options.maxPortableBytes ?? 500 * 1024 ** 3))
				throw new MediaError("package_limit", "Portable originals exceed the configured package limit.");
			const temporary = join(base, `.export-${randomUUID()}`);
			await mkdir(join(temporary, "media"), { recursive: true, mode: 0o700 });
			try {
				const paths = new Map<string, string>();
				let copied = 0;
				for (const [checksum, record] of unique) {
					options.signal?.throwIfAborted();
					const extension = /^\.[a-z0-9]{1,8}$/i.test(extname(record.filename))
						? extname(record.filename).toLowerCase()
						: ".media";
					const relative = `media/${checksum}${extension}`;
					paths.set(checksum, relative);
					if (options.portable) {
						await this.options.media.options.authorize(context, input.projectId, "download");
						const source = await openContained(record.path, [
							join(this.options.media.root, "originals"),
							...this.options.media.options.importRoots,
						]);
						try {
							if (
								(await copyHandle(source, join(temporary, relative), record.size, options.signal)) !==
								checksum
							)
								throw new MediaError("changed_media", "Original changed during packaging.");
						} finally {
							await source.close();
						}
					}
					copied += record.size;
					options.onProgress?.(bytes ? (copied / bytes) * 0.95 : 0.95);
				}
				const manifest = {
					version: 1,
					revisionId: input.revisionId,
					includesOriginals: options.portable,
					media: [...media.values()].map((record) => ({
						mediaId: record.id,
						originalName: record.filename,
						checksum: record.fingerprint,
						bytes: record.size,
						path:
							paths.get(record.fingerprint) ??
							(() => {
								throw new Error("Missing package path.");
							})(),
						sourceTimecode: record.descriptor.sourceTimecode,
						frameRate: record.descriptor.frameRate,
					})),
				};
				const references = manifest.media.map((entry) => ({
					mediaId: entry.mediaId,
					targetUrl: entry.path.split("/").map(encodeURIComponent).join("/"),
				}));
				const timeline = this.options.writeOtio(input.document, [...media.values()], references);
				JSON.parse(timeline);
				await writeFile(join(temporary, "timeline.otio"), timeline, { flag: "wx", mode: 0o600 });
				await writeFile(join(temporary, "manifest.json"), JSON.stringify(manifest, null, 2), {
					flag: "wx",
					mode: 0o600,
				});
				options.signal?.throwIfAborted();
				await this.authorize(context, input, "export");
				if (options.portable)
					await this.options.media.options.authorize(context, input.projectId, "download");
				const artifact: Artifact = {
					version: 1,
					projectId: input.projectId,
					revisionId: input.revisionId,
					documentHash: hash,
					kind,
					path: join(destination, "timeline.otio"),
					fingerprint: createHash("sha256").update(timeline).digest("hex"),
					bytes: (await stat(join(temporary, "timeline.otio"))).size + (options.portable ? bytes : 0),
					validation: { decoded: false },
				};
				await writeFile(join(temporary, "artifact.json"), JSON.stringify(artifact), {
					flag: "wx",
					mode: 0o600,
				});
				const published = await this.promote(temporary, destination, artifact);
				options.onProgress?.(1);
				return published;
			} finally {
				await rm(temporary, { recursive: true, force: true });
			}
		}, options.signal);
	}
	private async promote(temporary: string, destination: string, artifact: Artifact): Promise<Artifact> {
		try {
			await rename(temporary, destination);
			return artifact;
		} catch (error) {
			if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
			const existing = await this.existing(destination, artifact.documentHash, artifact.kind);
			if (!existing) throw error;
			return existing;
		}
	}
}
