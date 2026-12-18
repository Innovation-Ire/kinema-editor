import { spawn } from "node:child_process";
import { MediaError, type MediaProbe, type Rate, type ToolRunner } from "./contracts.ts";

export class ProcessPool {
	private active = 0;
	private waiting: (() => void)[] = [];
	constructor(
		private readonly limit = 2,
		private readonly maxQueue = 32,
	) {
		if (!Number.isInteger(limit) || limit < 1 || limit > 8) throw new Error("Invalid process limit.");
	}
	async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
		signal?.throwIfAborted();
		if (this.active >= this.limit) {
			if (this.waiting.length >= this.maxQueue) throw new MediaError("busy", "Media worker queue is full.");
			await new Promise<void>((resolve, reject) => {
				const ready = () => {
					signal?.removeEventListener("abort", abort);
					resolve();
				};
				const abort = () => {
					const index = this.waiting.indexOf(ready);
					if (index >= 0) {
						this.waiting.splice(index, 1);
						reject(new MediaError("cancelled", "Queued media operation cancelled."));
					}
				};
				this.waiting.push(ready);
				signal?.addEventListener("abort", abort, { once: true });
				if (signal?.aborted) abort();
			});
		} else this.active++;
		try {
			signal?.throwIfAborted();
			return await task();
		} finally {
			const next = this.waiting.shift();
			if (next) next();
			else this.active--;
		}
	}
}
/** Executable paths are trusted host configuration, never request or model input. */
export function createToolRunner(
	paths: { ffmpeg: string; ffprobe: string },
	pool = new ProcessPool(),
): ToolRunner {
	return (tool, args, options = {}) =>
		pool.run(
			() =>
				new Promise<string>((resolve, reject) => {
					options.signal?.throwIfAborted();
					const child = spawn(paths[tool], [...args], { shell: false, stdio: ["ignore", "pipe", "pipe"] });
					let stdout = "",
						stderr = "",
						pending = "";
					let failure: Error | undefined;
					const stop = (error: Error) => {
						failure ??= error;
						child.kill("SIGKILL");
					};
					const abort = () => stop(new MediaError("cancelled", "Media operation cancelled."));
					options.signal?.addEventListener("abort", abort, { once: true });
					if (options.signal?.aborted) abort();
					const timer = setTimeout(
						() => stop(new MediaError("timeout", "Media process exceeded its deadline.")),
						Math.min(options.timeoutMs ?? 120_000, 6 * 60 * 60 * 1000),
					);
					child.stdout.on("data", (chunk: Buffer) => {
						if (options.onProgress) {
							pending += chunk.toString();
							const lines = pending.split("\n");
							pending = lines.pop() ?? "";
							if (pending.length > 8192) return stop(new Error("Invalid progress output."));
							for (const line of lines) {
								const match = /^out_time_us=(\d+)$/.exec(line.trim());
								if (match) {
									try {
										options.onProgress(Number(match[1]) / 1e6);
									} catch (error) {
										stop(error as Error);
									}
								}
							}
						} else {
							stdout += chunk.toString();
							if (stdout.length > 8 * 1024 * 1024)
								stop(new MediaError("output_limit", "Probe output exceeded its limit."));
						}
					});
					child.stderr.on("data", (chunk: Buffer) => {
						stderr = (stderr + chunk.toString()).slice(-8192);
					});
					child.on("error", (error) => {
						failure = error;
					});
					child.on("close", (code) => {
						clearTimeout(timer);
						options.signal?.removeEventListener("abort", abort);
						if (failure) reject(failure);
						else if (code !== 0)
							reject(new MediaError("media_process_failed", `${tool} failed (${code}): ${stderr}`));
						else resolve(stdout);
					});
				}),
			options.signal,
		);
}
export const INPUT_SECURITY = ["-protocol_whitelist", "file,pipe", "-threads", "2"];
export const FFMPEG_BASE = [
	"-hide_banner",
	"-nostdin",
	"-loglevel",
	"error",
	"-xerror",
	"-y",
	"-filter_threads",
	"2",
	"-filter_complex_threads",
	"2",
];
export function parseRate(value: unknown): Rate | undefined {
	if (typeof value !== "string" || !/^\d+\/\d+$/.test(value)) return undefined;
	const [numerator = 0, denominator = 0] = value.split("/").map(Number);
	if (
		!Number.isSafeInteger(numerator) ||
		!Number.isSafeInteger(denominator) ||
		numerator <= 0 ||
		denominator <= 0 ||
		numerator / denominator > 1000
	)
		return undefined;
	return { numerator, denominator };
}
export async function probeMedia(run: ToolRunner, path: string, signal?: AbortSignal): Promise<MediaProbe> {
	const raw = JSON.parse(
		await run(
			"ffprobe",
			["-v", "error", ...INPUT_SECURITY, "-show_streams", "-show_format", "-of", "json", path],
			{ signal },
		),
	);
	const streams: MediaProbe["streams"] = [];
	let variableFrameRate = false;
	let sourceTimecode = raw.format?.tags?.timecode as string | undefined;
	for (const s of raw.streams ?? []) {
		if (s.codec_type !== "video" && s.codec_type !== "audio") continue;
		if (s.disposition?.attached_pic === 1) continue;
		if (!Number.isInteger(s.index) || s.index < 0)
			throw new MediaError("invalid_media", "Invalid stream index.");
		const rate = parseRate(s.avg_frame_rate);
		const nominal = parseRate(s.r_frame_rate);
		if (
			s.codec_type === "video" &&
			(!rate || !nominal || rate.numerator * nominal.denominator !== nominal.numerator * rate.denominator)
		)
			variableFrameRate = true;
		if (s.tags?.timecode) sourceTimecode = s.tags.timecode;
		streams.push({
			index: s.index,
			kind: s.codec_type,
			codec: s.codec_name ?? "unknown",
			width: s.width,
			height: s.height,
			rate,
			sampleRate: Number(s.sample_rate) || undefined,
			duration: Number(s.duration) || undefined,
			frameCount:
				Number.isSafeInteger(Number(s.nb_frames)) && Number(s.nb_frames) > 0
					? Number(s.nb_frames)
					: undefined,
			startTime: (Number(s.start_time) || 0) - (Number(raw.format?.start_time) || 0),
		});
	}
	const duration = Number(raw.format?.duration);
	if (!streams.length || !Number.isFinite(duration) || duration <= 0 || duration > 86400)
		throw new MediaError("invalid_media", "Media needs finite playable streams of at most 24 hours.");
	return { duration, streams, variableFrameRate, sourceTimecode };
}
