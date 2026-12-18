import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, mkdtemp, open, readFile, rm, stat, unlink } from "node:fs/promises";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { parseByteRange } from "../../../desktop/src/shared/byte-range.ts";
import {
	type Authorize,
	type InspectionOptions,
	type LocalTranscription,
	MediaError,
	type MediaRecord,
	type MediaRepository,
	type ToolRunner,
	type TranscriptCue,
	type TranscriptResult,
	type UploadRecord,
} from "./contracts.ts";
import {
	copyHandle,
	fingerprint,
	openContained,
	privateDirectory,
	promoteFile,
	safeId,
	writeAll,
} from "./files.ts";
import { FFMPEG_BASE, INPUT_SECURITY, ProcessPool, probeMedia } from "./process.ts";

const TYPES: Record<string, { extensions: string[]; signature: (b: Buffer) => boolean }> = {
	"video/mp4": { extensions: [".mp4", ".m4v"], signature: (b) => b.toString("ascii", 4, 8) === "ftyp" },
	"video/quicktime": {
		extensions: [".mov"],
		signature: (b) => ["ftyp", "moov", "mdat", "wide"].includes(b.toString("ascii", 4, 8)),
	},
	"audio/mp4": { extensions: [".m4a"], signature: (b) => b.toString("ascii", 4, 8) === "ftyp" },
	"video/webm": {
		extensions: [".webm"],
		signature: (b) => b.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])),
	},
	"video/x-matroska": {
		extensions: [".mkv"],
		signature: (b) => b.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])),
	},
	"audio/wav": {
		extensions: [".wav"],
		signature: (b) =>
			["RIFF", "RF64"].includes(b.toString("ascii", 0, 4)) && b.toString("ascii", 8, 12) === "WAVE",
	},
	"audio/mpeg": {
		extensions: [".mp3"],
		signature: (b) => b.toString("ascii", 0, 3) === "ID3" || (b[0] === 0xff && ((b[1] ?? 0) & 0xe0) === 0xe0),
	},
	"audio/flac": { extensions: [".flac"], signature: (b) => b.toString("ascii", 0, 4) === "fLaC" },
	"video/x-msvideo": {
		extensions: [".avi"],
		signature: (b) => b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "AVI ",
	},
	"application/mxf": {
		extensions: [".mxf"],
		signature: (b) => b.subarray(0, 4).equals(Buffer.from([6, 14, 43, 52])),
	},
};
export function validateDeclaration(filename: string, contentType: string): void {
	if (
		!filename ||
		filename.length > 255 ||
		filename !== basename(filename) ||
		Array.from(filename).some(
			(character) => character === "\\" || character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
		)
	)
		throw new MediaError("invalid_filename", "Use a plain media filename.");
	if (!TYPES[contentType]?.extensions.includes(extname(filename).toLowerCase()))
		throw new MediaError("invalid_type", "Unsupported media type or extension mismatch.");
}
export function validateSignature(bytes: Buffer, contentType: string): void {
	if (bytes.length < 12 || !TYPES[contentType]?.signature(bytes))
		throw new MediaError("invalid_signature", "File signature does not match the declared media type.");
}
export type MediaServiceOptions<Context> = {
	root: string;
	importRoots: readonly string[];
	repository: MediaRepository;
	authorize: Authorize<Context>;
	run: ToolRunner;
	maxFileBytes?: number;
	transcription?: LocalTranscription;
	uploadOwner?: (context: Context) => string;
};
/** Internal service: route handlers must not serialize path/probe or expose importFile to remote callers. */
export class MediaService<Context> {
	readonly root: string;
	readonly maxFileBytes: number;
	private readonly transcriptionPool = new ProcessPool(1, 4);
	private readonly derived = new Map<string, Promise<string>>();
	constructor(readonly options: MediaServiceOptions<Context>) {
		this.root = resolve(options.root);
		this.maxFileBytes = options.maxFileBytes ?? 100 * 1024 ** 3;
	}
	async initialize(): Promise<void> {
		await privateDirectory(this.root);
		for (const part of ["originals", "uploads", "derived"]) await privateDirectory(join(this.root, part));
	}
	private async directory(part: string): Promise<string> {
		return privateDirectory(join(this.root, part));
	}
	private async uploadPath(id: string): Promise<string> {
		return join(await this.directory("uploads"), `${safeId(id)}.part`);
	}
	async importFile(
		context: Context,
		projectId: string,
		path: string,
		contentType: string,
		signal?: AbortSignal,
	): Promise<MediaRecord> {
		await this.options.authorize(context, projectId, "import");
		const filename = basename(path);
		validateDeclaration(filename, contentType);
		const source = await openContained(path, this.options.importRoots);
		const temporary = await this.uploadPath(randomUUID());
		try {
			await copyHandle(source, temporary, this.maxFileBytes, signal);
			return await this.ingest(context, projectId, temporary, filename, contentType, undefined, signal);
		} finally {
			await source.close();
			await unlink(temporary).catch(() => {});
		}
	}
	async beginUpload(
		context: Context,
		projectId: string,
		input: Pick<UploadRecord, "filename" | "contentType" | "size" | "checksum">,
	): Promise<UploadRecord> {
		await this.options.authorize(context, projectId, "import");
		validateDeclaration(input.filename, input.contentType);
		if (
			!Number.isSafeInteger(input.size) ||
			input.size < 12 ||
			input.size > this.maxFileBytes ||
			!/^[a-f0-9]{64}$/.test(input.checksum)
		)
			throw new MediaError("invalid_upload", "Upload needs a bounded size and SHA-256 checksum.");
		const record: UploadRecord = {
			...input,
			userId:
				this.options.uploadOwner?.(context) ??
				(context && typeof context === "object" && "userId" in context && typeof context.userId === "string"
					? context.userId
					: undefined),
			id: randomUUID(),
			projectId,
			offset: 0,
			expiresAt: Date.now() + 24 * 60 * 60 * 1000,
		};
		const path = await this.uploadPath(record.id);
		const handle = await open(path, "wx", 0o600);
		await handle.close();
		try {
			await this.options.repository.createUpload(record);
		} catch (error) {
			await unlink(path);
			throw error;
		}
		return record;
	}
	async uploadStatus(context: Context, projectId: string, id: string): Promise<UploadRecord> {
		await this.options.authorize(context, projectId, "import");
		return this.options.repository.withUpload(projectId, safeId(id), async (record) => {
			this.checkUpload(record, projectId);
			return { ...record };
		});
	}
	private checkUpload(record: UploadRecord, projectId: string): void {
		if (record.projectId !== projectId) throw new MediaError("not_found", "Upload not found.");
		if (record.expiresAt < Date.now() && !record.mediaId)
			throw new MediaError("upload_expired", "Upload expired.");
	}
	async appendUpload(
		context: Context,
		projectId: string,
		id: string,
		offset: number,
		bytes: Uint8Array,
	): Promise<number> {
		await this.options.authorize(context, projectId, "import");
		if (
			!Number.isSafeInteger(offset) ||
			offset < 0 ||
			bytes.byteLength < 1 ||
			bytes.byteLength > 16 * 1024 ** 2
		)
			throw new MediaError("invalid_chunk", "Invalid upload offset or chunk size.");
		return this.options.repository.withUpload(projectId, safeId(id), async (record, save) => {
			this.checkUpload(record, projectId);
			if (record.mediaId) throw new MediaError("upload_complete", "Upload already completed.");
			if (offset + bytes.byteLength > record.size || offset > record.offset)
				throw new MediaError("offset_conflict", `Expected offset ${record.offset}.`);
			const handle = await open(await this.uploadPath(id), constants.O_RDWR | constants.O_NOFOLLOW);
			try {
				if ((await handle.stat()).size < record.offset)
					throw new MediaError("upload_corrupt", "Committed upload bytes are missing.");
				if (offset < record.offset) {
					if (offset + bytes.byteLength > record.offset)
						throw new MediaError("offset_conflict", `Expected offset ${record.offset}.`);
					const existing = Buffer.alloc(bytes.byteLength);
					const read = await handle.read(existing, 0, existing.length, offset);
					if (read.bytesRead !== existing.length || !existing.equals(bytes))
						throw new MediaError("chunk_conflict", "Retry differs from committed upload bytes.");
					return record.offset;
				}
				await handle.truncate(record.offset);
				await writeAll(handle, bytes, offset);
				await handle.sync();
				await save({ ...record, offset: offset + bytes.byteLength });
				return offset + bytes.byteLength;
			} finally {
				await handle.close();
			}
		});
	}
	async finishUpload(
		context: Context,
		projectId: string,
		id: string,
		signal?: AbortSignal,
	): Promise<MediaRecord> {
		await this.options.authorize(context, projectId, "import");
		const completed = await this.options.repository.withUpload(
			projectId,
			safeId(id),
			async (record, save) => {
				this.checkUpload(record, projectId);
				if (record.mediaId) return this.resolve(context, projectId, record.mediaId);
				if (record.offset !== record.size) throw new MediaError("incomplete_upload", "Upload is incomplete.");
				const source = await this.uploadPath(id);
				// Preserve resumable bytes until both metadata writes commit, even after a crash.
				const temporary = await this.uploadPath(randomUUID());
				const handle = await openContained(source, [this.root]);
				try {
					if ((await handle.stat()).size !== record.size)
						throw new MediaError("size_mismatch", "Upload size differs.");
					await copyHandle(handle, temporary, record.size, signal);
					const media = await this.ingest(
						context,
						projectId,
						temporary,
						record.filename,
						record.contentType,
						record.checksum,
						signal,
					);
					await save({ ...record, mediaId: media.id });
					return media;
				} finally {
					await handle.close();
					await unlink(temporary).catch(() => {});
				}
			},
		);
		await unlink(await this.uploadPath(id)).catch(() => {});
		return completed;
	}
	async cancelUpload(context: Context, projectId: string, id: string): Promise<void> {
		await this.options.authorize(context, projectId, "import");
		await this.options.repository.withUpload(projectId, safeId(id), async (record, save) => {
			if (record.projectId !== projectId) throw new MediaError("not_found", "Upload not found.");
			if (record.mediaId) return;
			await save({ ...record, expiresAt: 0 });
			await unlink(await this.uploadPath(id)).catch(() => {});
		});
	}
	private async ingest(
		context: Context,
		projectId: string,
		temporary: string,
		filename: string,
		contentType: string,
		expected?: string,
		signal?: AbortSignal,
	): Promise<MediaRecord> {
		const handle = await openContained(temporary, [this.root]);
		let checksum: string;
		let size: number;
		try {
			size = (await handle.stat()).size;
			const header = Buffer.alloc(32);
			const read = await handle.read(header, 0, 32, 0);
			validateSignature(header.subarray(0, read.bytesRead), contentType);
			checksum = await fingerprint(handle);
		} finally {
			await handle.close();
		}
		if (expected && expected !== checksum)
			throw new MediaError("checksum_mismatch", "Original checksum does not match.");
		const probe = await probeMedia(this.options.run, temporary, signal);
		const video = probe.streams.find((s) => s.kind === "video");
		const audio = probe.streams.find((s) => s.kind === "audio");
		if ((contentType.startsWith("video/") && !video) || (contentType.startsWith("audio/") && !audio))
			throw new MediaError("invalid_streams", "Media streams do not match the declared type.");
		const rate = video?.rate ?? { numerator: audio?.sampleRate ?? 48000, denominator: 1 };
		const id = randomUUID();
		const path = join(await this.directory("originals"), checksum);
		signal?.throwIfAborted();
		await this.options.authorize(context, projectId, "import");
		await chmod(temporary, 0o400);
		await promoteFile(temporary, path, checksum);
		return this.options.repository.put({
			id,
			projectId,
			filename,
			contentType,
			size,
			path,
			fingerprint: checksum,
			probe,
			descriptor: {
				id,
				filename,
				fingerprint: checksum,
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
	}
	async resolve(
		context: Context,
		projectId: string,
		id: string,
		expectedFingerprint?: string,
	): Promise<MediaRecord> {
		await this.options.authorize(context, projectId, "read");
		const record = await this.options.repository.get(projectId, id);
		if (!record || record.projectId !== projectId) throw new MediaError("not_found", "Media not found.");
		if (expectedFingerprint && record.fingerprint !== expectedFingerprint)
			throw new MediaError("changed_media", "Revision fingerprint does not match media.");
		const handle = await openContained(record.path, [join(this.root, "originals")]);
		try {
			if ((await handle.stat()).size !== record.size || (await fingerprint(handle)) !== record.fingerprint)
				throw new MediaError("changed_media", "Original is changed; verified relinking is required.");
		} finally {
			await handle.close();
		}
		return record;
	}
	async relink(
		context: Context,
		projectId: string,
		id: string,
		candidate: string,
		signal?: AbortSignal,
	): Promise<MediaRecord> {
		await this.options.authorize(context, projectId, "import");
		const record = await this.options.repository.get(projectId, id);
		if (!record || record.projectId !== projectId) throw new MediaError("not_found", "Media not found.");
		const handle = await openContained(candidate, this.options.importRoots);
		const temporary = await this.uploadPath(randomUUID());
		try {
			const hash = await copyHandle(handle, temporary, this.maxFileBytes, signal);
			if (hash !== record.fingerprint)
				throw new MediaError("relink_mismatch", "Relink must match the original fingerprint, not its name.");
			// A new immutable location permits recovery from a damaged cached object without replacing it.
			const path = join(await this.directory("originals"), `${hash}-${randomUUID()}`);
			await chmod(temporary, 0o400);
			await this.options.authorize(context, projectId, "import");
			await promoteFile(temporary, path, hash);
			await this.options.repository.relink(projectId, id, path);
			return { ...record, path };
		} finally {
			await handle.close();
			await unlink(temporary).catch(() => {});
		}
	}
	private async derive(
		key: string,
		build: (temporary: string) => Promise<void>,
		extension: string,
	): Promise<string> {
		const active = this.derived.get(key);
		if (active) return active;
		const work = (async () => {
			const directory = await this.directory("derived");
			const path = join(directory, `${key}.${extension}`);
			if (
				await stat(path)
					.then((s) => s.isFile() && s.size > 0)
					.catch(() => false)
			)
				return path;
			const temporary = join(directory, `${randomUUID()}.${extension}`);
			try {
				await build(temporary);
				const handle = await openContained(temporary, [directory]);
				let hash: string;
				try {
					if (!(await handle.stat()).size) throw new Error("Empty derived media.");
					hash = await fingerprint(handle);
				} finally {
					await handle.close();
				}
				await promoteFile(temporary, path, hash);
				return path;
			} finally {
				await unlink(temporary).catch(() => {});
			}
		})();
		this.derived.set(key, work);
		try {
			return await work;
		} finally {
			this.derived.delete(key);
		}
	}
	async playback(
		context: Context,
		projectId: string,
		id: string,
		request: Request,
		signal?: AbortSignal,
	): Promise<Response> {
		const record = await this.resolve(context, projectId, id);
		const path = await this.derive(
			`${record.fingerprint}-playback-v1`,
			async (temporary) => {
				await this.options.run(
					"ffmpeg",
					[
						...FFMPEG_BASE,
						...INPUT_SECURITY,
						"-i",
						record.path,
						"-map",
						"0:v:0?",
						"-map",
						"0:a:0?",
						"-c:v",
						"libx264",
						"-preset",
						"veryfast",
						"-pix_fmt",
						"yuv420p",
						"-vf",
						"scale=trunc(iw/2)*2:trunc(ih/2)*2",
						"-c:a",
						"aac",
						"-ar",
						"48000",
						"-ac",
						"2",
						"-movflags",
						"+faststart",
						"-threads",
						"2",
						temporary,
					],
					{ signal, timeoutMs: 6 * 60 * 60 * 1000 },
				);
			},
			"mp4",
		);
		await this.options.authorize(context, projectId, "read");
		return serveFile(request, path, "video/mp4", [join(this.root, "derived")]);
	}
	async original(context: Context, projectId: string, id: string, request: Request): Promise<Response> {
		await this.options.authorize(context, projectId, "download");
		const record = await this.resolve(context, projectId, id);
		return serveFile(request, record.path, record.contentType, [join(this.root, "originals")]);
	}
	async thumbnail(
		context: Context,
		projectId: string,
		id: string,
		seconds: number,
		width = 640,
		signal?: AbortSignal,
	): Promise<Response> {
		const record = await this.resolve(context, projectId, id);
		if (
			!record.descriptor.hasVideo ||
			!Number.isFinite(seconds) ||
			seconds < 0 ||
			seconds >= record.probe.duration ||
			!Number.isInteger(width) ||
			width < 64 ||
			width > 1920
		)
			throw new MediaError("invalid_frame", "Invalid thumbnail time or width.");
		const key = createHash("sha256")
			.update(`${record.fingerprint}:${seconds.toFixed(6)}:${width}`)
			.digest("hex");
		const path = await this.derive(
			key,
			async (temporary) => {
				await this.options.run(
					"ffmpeg",
					[
						...FFMPEG_BASE,
						...INPUT_SECURITY,
						"-ss",
						seconds.toFixed(6),
						"-i",
						record.path,
						"-map",
						"0:v:0",
						"-frames:v",
						"1",
						"-vf",
						`scale=${width}:-2`,
						"-q:v",
						"3",
						"-threads",
						"2",
						temporary,
					],
					{ signal },
				);
			},
			"jpg",
		);
		await this.options.authorize(context, projectId, "read");
		return serveFile(new Request("http://host/thumbnail"), path, "image/jpeg", [join(this.root, "derived")]);
	}
	async waveform(context: Context, projectId: string, id: string, signal: AbortSignal) {
		const record = await this.resolve(context, projectId, id);
		if (!record.descriptor.hasAudio || record.descriptor.hasVideo || record.probe.duration > 600)
			throw new MediaError("invalid_range", "Waveform inspection requires at most ten minutes of audio.");
		const path = await this.derive(
			createHash("sha256")
				.update(record.fingerprint + ":waveform")
				.digest("hex"),
			async (temporary) => {
				await this.options.run(
					"ffmpeg",
					[
						...FFMPEG_BASE,
						...INPUT_SECURITY,
						"-t",
						"600",
						"-i",
						record.path,
						"-filter_complex",
						"[0:a:0]aresample=8000,aformat=channel_layouts=mono,showwavespic=s=640x120:colors=white",
						"-frames:v",
						"1",
						"-threads",
						"2",
						temporary,
					],
					{ signal },
				);
			},
			"jpg",
		);
		await this.options.authorize(context, projectId, "read");
		return serveFile(new Request("http://host/waveform"), path, "image/jpeg", [join(this.root, "derived")]);
	}
	async contactSheet(
		context: Context,
		projectId: string,
		id: string,
		start: number,
		end: number,
		count = 12,
		signal?: AbortSignal,
	): Promise<{ image: Response; times: number[] }> {
		const record = await this.resolve(context, projectId, id);
		if (
			!record.descriptor.hasVideo ||
			!Number.isFinite(start) ||
			!Number.isFinite(end) ||
			start < 0 ||
			end <= start ||
			end > record.probe.duration ||
			!Number.isInteger(count) ||
			count < 1 ||
			count > 36
		)
			throw new MediaError("invalid_range", "Contact sheet range or count is invalid.");
		const times = Array.from({ length: count }, (_, i) => start + (i * (end - start)) / count);
		const key = createHash("sha256")
			.update(`${record.fingerprint}:sheet:${start}:${end}:${count}`)
			.digest("hex");
		const path = await this.derive(
			key,
			async (temporary) => {
				await this.options.run(
					"ffmpeg",
					[
						...FFMPEG_BASE,
						...INPUT_SECURITY,
						"-ss",
						start.toFixed(6),
						"-t",
						(end - start).toFixed(6),
						"-i",
						record.path,
						"-vf",
						`fps=${count / (end - start)},scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2,tile=${Math.min(6, count)}x${Math.ceil(count / Math.min(6, count))}:nb_frames=${count}`,
						"-frames:v",
						"1",
						"-threads",
						"2",
						temporary,
					],
					{ signal },
				);
			},
			"jpg",
		);
		await this.options.authorize(context, projectId, "read");
		return {
			image: await serveFile(new Request("http://host/sheet"), path, "image/jpeg", [
				join(this.root, "derived"),
			]),
			times,
		};
	}

	async inspect(
		context: Context,
		projectId: string,
		id: string,
		options: InspectionOptions = {},
		signal?: AbortSignal,
	) {
		const record = await this.resolve(context, projectId, id);
		const { start, end, frames } = inspectionFrames(record, options);
		const stills: { frame: number; mime: "image/jpeg"; base64: string }[] = [];
		const rate = record.descriptor.frameRate.numerator / record.descriptor.frameRate.denominator;
		if (record.descriptor.hasVideo)
			for (const frame of frames) {
				signal?.throwIfAborted();
				const image = await this.thumbnail(context, projectId, id, frame / rate, 640, signal);
				if (
					!image.ok ||
					image.headers.get("content-type") !== "image/jpeg" ||
					Number(image.headers.get("content-length")) > 1_500_000
				) {
					await image.body?.cancel();
					throw new MediaError("invalid_still", "Invalid inspection still.");
				}
				const reader = image.body?.getReader();
				if (!reader) throw new MediaError("invalid_still", "Missing inspection still.");
				const parts: Uint8Array[] = [];
				let size = 0;
				try {
					for (;;) {
						signal?.throwIfAborted();
						const part = await reader.read();
						if (part.done) break;
						size += part.value.length;
						if (size > 1_500_000) throw new MediaError("size_limit", "Inspection still exceeds budget.");
						parts.push(part.value);
					}
				} finally {
					await reader.cancel();
					reader.releaseLock();
				}
				stills.push({ frame, mime: "image/jpeg", base64: Buffer.concat(parts).toString("base64") });
			}
		const transcript = await this.transcript(context, projectId, id, start, end, signal);
		await this.options.authorize(context, projectId, "read");
		return {
			assetId: id,
			fingerprint: record.fingerprint,
			startFrame: Math.floor(start * rate),
			endFrame: Math.min(record.descriptor.durationFrames, Math.ceil(end * rate)),
			stills,
			transcript,
		};
	}
	async transcript(
		context: Context,
		projectId: string,
		id: string,
		start = 0,
		end = 86400,
		signal?: AbortSignal,
	): Promise<TranscriptResult> {
		const record = await this.resolve(context, projectId, id);
		if (
			!Number.isFinite(start) ||
			!Number.isFinite(end) ||
			start < 0 ||
			end <= start ||
			start >= record.probe.duration
		)
			throw new MediaError("invalid_range", "Invalid transcript range.");
		end = Math.min(end, record.probe.duration);
		const existing = await this.options.repository.transcript(projectId, id);
		if (existing !== null)
			return { status: "ready", cues: existing.filter((c) => c.start < end && c.end > start).slice(0, 2000) };
		if (!record.descriptor.hasAudio) return { status: "unavailable", cues: [] };
		const config = this.options.transcription;
		if (!config) return { status: "unavailable", cues: [], reason: "Local transcription is not configured." };
		if (end - start > 300)
			return {
				status: "unavailable",
				cues: [],
				reason: "Select a transcription range of at most 300 seconds.",
			};
		if (!isAbsolute(config.executable) || !isAbsolute(config.modelPath))
			return {
				status: "unavailable",
				cues: [],
				reason: "Local transcription requires absolute executable and existing model paths.",
			};
		try {
			await access(config.executable, constants.X_OK);
			if (!(await stat(config.modelPath)).isFile()) throw new Error();
		} catch {
			return {
				status: "unavailable",
				cues: [],
				reason: "Configured local executable or model is unavailable.",
			};
		}
		return this.transcriptionPool.run(async () => {
			const directory = await mkdtemp(join(await this.directory("derived"), "transcript-"));
			try {
				signal?.throwIfAborted();
				await this.options.authorize(context, projectId, "read");
				const audio = join(directory, "speech.wav");
				await this.options.run(
					"ffmpeg",
					[
						...FFMPEG_BASE,
						...INPUT_SECURITY,
						"-ss",
						String(start),
						"-i",
						record.path,
						"-t",
						String(end - start),
						"-vn",
						"-ac",
						"1",
						"-ar",
						"16000",
						"-c:a",
						"pcm_s16le",
						"-threads",
						"1",
						audio,
					],
					{ signal, timeoutMs: 120000 },
				);
				await promisify(execFile)(
					config.executable,
					[
						audio,
						"--model",
						config.modelPath,
						"--output_format",
						"json",
						"--output_dir",
						directory,
						"--fp16",
						"False",
						"--verbose",
						"False",
						"--threads",
						"1",
					],
					{
						signal,
						timeout: Math.min(600000, Math.max(1000, config.timeoutMs ?? 300000)),
						maxBuffer: 1024 * 1024,
						shell: false,
					},
				);
				const output = join(directory, "speech.json");
				if ((await stat(output)).size > 2 * 1024 * 1024)
					throw new MediaError("size_limit", "Transcript output exceeds budget.");
				const cues = parseLocalTranscript(JSON.parse(await readFile(output, "utf8")), start, end);
				await this.resolve(context, projectId, id, record.fingerprint);
				signal?.throwIfAborted();
				if (start === 0 && end === record.probe.duration)
					await this.options.repository.putTranscript?.(projectId, id, cues);
				return { status: "ready" as const, cues };
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
		}, signal);
	}
}

export async function serveFile(
	request: Request,
	path: string,
	contentType: string,
	roots: readonly string[],
): Promise<Response> {
	if (request.method !== "GET" && request.method !== "HEAD")
		return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
	const handle = await openContained(path, roots);
	try {
		const { size } = await handle.stat();
		const range = parseByteRange(request.headers.get("range"), size);
		const headers = new Headers({
			"Content-Type": contentType,
			"Accept-Ranges": "bytes",
			"Cache-Control": "private, no-store",
			"X-Content-Type-Options": "nosniff",
		});
		if (range === "unsatisfiable") {
			await handle.close();
			headers.set("Content-Range", `bytes */${size}`);
			return new Response(null, { status: 416, headers });
		}
		let position = range?.start ?? 0;
		let remaining = (range?.end ?? size - 1) - position + 1;
		headers.set("Content-Length", String(remaining));
		if (range) headers.set("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
		const status = range ? 206 : 200;
		if (request.method === "HEAD" || !remaining) {
			await handle.close();
			return new Response(null, { status, headers });
		}
		const body = new ReadableStream<Uint8Array>(
			{
				async pull(controller) {
					try {
						const buffer = Buffer.allocUnsafe(Math.min(1024 * 1024, remaining));
						const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
						if (!bytesRead) throw new Error("Media ended before its declared length.");
						position += bytesRead;
						remaining -= bytesRead;
						controller.enqueue(buffer.subarray(0, bytesRead));
						if (!remaining) {
							await handle.close();
							controller.close();
						}
					} catch (error) {
						await handle.close().catch(() => {});
						controller.error(error);
					}
				},
				async cancel() {
					await handle.close();
				},
			},
			{ highWaterMark: 0 },
		);
		return new Response(body, { status, headers });
	} catch (error) {
		await handle.close().catch(() => {});
		throw error;
	}
}

export function inspectionFrames(record: MediaRecord, options: InspectionOptions = {}) {
	const rate = record.descriptor.frameRate.numerator / record.descriptor.frameRate.denominator;
	const duration = Math.min(record.probe.duration, record.descriptor.durationFrames / rate);
	const start = options.startSeconds ?? 0,
		end = options.endSeconds ?? duration,
		count = options.sampleCount ?? 6,
		adjacent = options.adjacentFrames ?? 0;
	if (
		!Number.isFinite(start) ||
		!Number.isFinite(end) ||
		start < 0 ||
		end <= start ||
		end > duration ||
		!Number.isInteger(count) ||
		count < 1 ||
		count > 12 ||
		!Number.isInteger(adjacent) ||
		adjacent < 0 ||
		adjacent > 2 ||
		count * (2 * adjacent + 1) > 24
	)
		throw new MediaError("invalid_range", "Inspection range or sample budget is invalid.");
	const first = Math.ceil(start * rate),
		last = Math.min(record.descriptor.durationFrames - 1, Math.ceil(end * rate) - 1);
	if (first > last) throw new MediaError("invalid_range", "Inspection range contains no frames.");
	const frames = new Set<number>();
	for (let i = 0; i < count; i++) {
		const anchor = count === 1 ? first : Math.round(first + (i * (last - first)) / (count - 1));
		for (let offset = -adjacent; offset <= adjacent; offset++)
			frames.add(Math.max(first, Math.min(last, anchor + offset)));
	}
	return { start, end, frames: [...frames].sort((a, b) => a - b) };
}
export function parseLocalTranscript(value: unknown, start: number, end: number): TranscriptCue[] {
	const segments = (value as { segments?: unknown })?.segments;
	if (!Array.isArray(segments) || segments.length > 2000)
		throw new MediaError("invalid_transcript", "Invalid local transcript output.");
	return segments
		.map((segment) => {
			if (typeof segment !== "object" || segment === null)
				throw new MediaError("invalid_transcript", "Invalid transcript segment.");
			const cue = segment as { start: unknown; end: unknown; text: unknown };
			if (
				typeof cue.start !== "number" ||
				typeof cue.end !== "number" ||
				!Number.isFinite(cue.start) ||
				!Number.isFinite(cue.end) ||
				cue.start < 0 ||
				cue.end <= cue.start ||
				typeof cue.text !== "string" ||
				cue.text.length > 4000
			)
				throw new MediaError("invalid_transcript", "Invalid transcript cue.");
			return {
				start: start + cue.start,
				end: Math.min(end, start + cue.end),
				text: cue.text.replace(/\s+/g, " ").trim(),
			};
		})
		.filter((c) => c.start < c.end && c.text);
}
