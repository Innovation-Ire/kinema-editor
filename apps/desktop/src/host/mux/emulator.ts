// A local stand-in for Mux Video, for the Worker running inside Kinema
// Desktop. The host routes the Worker's fetches to api.mux.com, image.mux.com
// and stream.mux.com here; everything works on the input file on disk with
// ffprobe/ffmpeg (and openai-whisper for generated captions).
//
// Asset state machine as the Worker expects it (apps/worker/media/process.ts):
// POST /assets answers `preparing` at once; in the background the input is
// resolved and probed, the asset turns `ready` or `errored`, and a signed
// video.asset.ready / video.asset.errored webhook goes into the Worker, which
// reads the asset back with GET /assets/:id.
//
// Its parts: images.ts (image.mux.com), stream.ts (stream.mux.com and the
// desktop window's playback) and transcripts.ts (generated captions). The
// class owns the state and hands it to them as one context object; the API,
// ingest and webhooks are here.
import type { ChildProcess } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { LocalPlayback, ToolPaths } from "../types.ts";
import { json, muxError, randomId } from "./common.ts";
import { handleImage, type ImagesContext } from "./images.ts";
import {
	type PlaybackAudience,
	type PlaybackClaims,
	type TokenKey,
	tokenKey,
	verifyPlaybackToken,
} from "./jwt.ts";
import { decidePlayback, displaySize, Limiter, type ProbeInfo, probeFile } from "./media.ts";
import { type AssetRecord, AssetStore, type TrackRecord } from "./store.ts";
import { type HlsJob, handleStream, playback, type StreamContext } from "./stream.ts";
import { enqueueTranscript, type TranscriptsContext } from "./transcripts.ts";

export type MuxEmulatorOptions = {
	/** You own it: mux.sqlite (node:sqlite) + cache/{frames,storyboards,hls,transcripts}. */
	dataDir: string;
	tools: ToolPaths;
	/** Verifies playback JWTs (RS256). */
	signingKey: { kid: string; publicKeyPem: string };
	webhookSecret: string;
	/** Presigned S3 GET URL the Worker passes as the asset input -> the bytes on disk (null if unknown). */
	resolveInput(url: string): Promise<{ path: string; sizeBytes: number } | null>;
	/** Delivers a signed POST /webhooks/mux Request into the Worker app. */
	deliverWebhook(request: Request): Promise<Response>;
	log?(level: "info" | "warn" | "error", message: string, extra?: unknown): void;
	/**
	 * Earliest time after create that an asset may turn ready (default 1500 ms).
	 * The Worker writes the new asset id only after POST /assets returns; a
	 * webhook that lands first is adopted by passthrough, and the Worker's own
	 * compare-and-set then treats its asset as surplus and deletes it.
	 */
	minReadyDelayMs?: number;
	/** Waits before each webhook attempt (default 0, 2 s, 5 s, 15 s, 60 s). */
	webhookRetryDelaysMs?: number[];
};

const MUX_API_PREFIX = "/video/v1";
const WEBHOOK_URL = "http://localhost/webhooks/mux";
const TIER_SHORT_SIDE: Record<string, number> = { "1080p": 1080, "1440p": 1440, "2160p": 2160 };

function gcd(a: number, b: number): number {
	return b === 0 ? a : gcd(b, a % b);
}

/** The asset's stored size: the display size scaled down to fit the resolution tier. */
function storedSize(probe: ProbeInfo, tier: string | null): { width: number; height: number } | null {
	if (!probe.video) return null;
	const shown = displaySize(probe.video);
	const cap = TIER_SHORT_SIDE[tier ?? "1080p"] ?? 1080;
	const short = Math.min(shown.width, shown.height);
	const long = Math.max(shown.width, shown.height);
	const scale = Math.min(1, cap / short, (cap * 16) / 9 / long);
	const even = (n: number) => Math.max(2, Math.round((n * scale) / 2) * 2);
	return scale < 1 ? { width: even(shown.width), height: even(shown.height) } : shown;
}

export class MuxEmulator {
	private readonly opts: MuxEmulatorOptions;
	private readonly store: AssetStore;
	private readonly key: TokenKey;
	private readonly cache: Record<"frames" | "storyboards" | "hls" | "transcripts" | "tmp", string>;
	private readonly children = new Set<ChildProcess>();
	private readonly hlsJobs = new Map<string, HlsJob>();
	private readonly inflight = new Map<string, Promise<Buffer>>();
	private readonly ingesting = new Set<string>();
	private readonly images = new Limiter(4);
	private readonly abort = new AbortController();
	private readonly whisper: TranscriptsContext["whisper"] = { chain: Promise.resolve(), run: null };
	private closed = false;
	/** What images.ts, stream.ts and transcripts.ts read and change. */
	private readonly context: ImagesContext & StreamContext & TranscriptsContext;

	constructor(opts: MuxEmulatorOptions) {
		this.opts = opts;
		const root = join(opts.dataDir, "cache");
		this.cache = {
			frames: join(root, "frames"),
			storyboards: join(root, "storyboards"),
			hls: join(root, "hls"),
			transcripts: join(root, "transcripts"),
			tmp: join(root, "tmp"),
		};
		rmSync(this.cache.tmp, { recursive: true, force: true });
		for (const dir of Object.values(this.cache)) mkdirSync(dir, { recursive: true });
		this.store = new AssetStore(join(opts.dataDir, "mux.sqlite"));
		this.key = tokenKey(opts.signingKey);
		this.context = {
			tools: opts.tools,
			cache: this.cache,
			store: this.store,
			children: this.children,
			images: this.images,
			inflight: this.inflight,
			hlsJobs: this.hlsJobs,
			whisper: this.whisper,
			closed: () => this.closed,
			log: (level, message, extra) => this.log(level, message, extra),
			update: (id, patch) => this.update(id, patch),
			verify: (url, aud, playbackId) => this.verify(url, aud, playbackId),
			readyAsset: (playbackId) => this.readyAsset(playbackId),
		};
		queueMicrotask(() => this.recover());
	}

	private log(level: "info" | "warn" | "error", message: string, extra?: unknown): void {
		this.opts.log?.(level, message, extra);
	}

	private get canTranscribe(): boolean {
		return !!this.opts.tools.whisper && !!this.opts.tools.ffmpeg;
	}

	/** After a restart: re-probe unfinished assets, redeliver unacknowledged webhooks, resume transcripts. */
	private recover(): void {
		for (const asset of this.store.all()) {
			if (asset.status === "preparing") void this.ingest(asset.id);
			else if (!asset.webhookDelivered) void this.deliverAssetWebhook(asset.id);
			for (const track of asset.tracks) {
				if (track.type === "text" && track.status === "preparing")
					enqueueTranscript(this.context, asset.id, track.id);
			}
		}
	}

	private update(id: string, patch: (record: AssetRecord) => AssetRecord): AssetRecord | null {
		const current = this.store.get(id);
		if (!current || this.closed) return null;
		const next = patch(current);
		this.store.put(next);
		return next;
	}

	private sleep(ms: number): Promise<void> {
		if (ms <= 0) return Promise.resolve();
		return delay(ms, undefined, { signal: this.abort.signal }).catch(() => {});
	}

	// -------------------------------------------------------------------------
	// Asset objects as Mux returns them

	private trackObject(asset: AssetRecord, track: TrackRecord): Record<string, unknown> {
		const duration = asset.probe?.durationSeconds ?? undefined;
		if (track.type === "video") {
			const size = asset.probe ? storedSize(asset.probe, asset.maxResolutionTier) : null;
			return {
				id: track.id,
				type: "video",
				max_width: size?.width,
				max_height: size?.height,
				max_frame_rate: asset.probe?.video?.frameRate ?? -1,
				duration,
			};
		}
		if (track.type === "audio") {
			return {
				id: track.id,
				type: "audio",
				primary: track.primary,
				status: track.status,
				max_channels: asset.probe?.audio[0]?.channels ?? undefined,
				duration,
			};
		}
		return {
			id: track.id,
			type: "text",
			text_type: "subtitles",
			text_source: track.textSource,
			language_code: track.languageCode,
			name: track.name,
			closed_captions: false,
			status: track.status,
		};
	}

	private assetObject(asset: AssetRecord): Record<string, unknown> {
		const out: Record<string, unknown> = {
			id: asset.id,
			status: asset.status,
			created_at: String(Math.floor(asset.createdAt / 1000)),
			playback_ids: [{ id: asset.playbackId, policy: "signed" }],
			video_quality: asset.videoQuality ?? "basic",
			max_resolution_tier: asset.maxResolutionTier ?? "1080p",
			mp4_support: "none",
			master_access: "none",
			tracks: asset.tracks.map((t) => this.trackObject(asset, t)),
		};
		if (asset.passthrough !== null) out.passthrough = asset.passthrough;
		if (asset.status === "ready" && asset.probe) {
			out.duration = asset.probe.durationSeconds ?? undefined;
			out.resolution_tier = asset.maxResolutionTier ?? "1080p";
			out.max_stored_frame_rate = asset.probe.video?.frameRate ?? undefined;
			const size = storedSize(asset.probe, asset.maxResolutionTier);
			if (size) {
				const d = gcd(size.width, size.height);
				out.aspect_ratio = `${size.width / d}:${size.height / d}`;
			}
		}
		if (asset.status === "errored" && asset.error) out.errors = asset.error;
		return out;
	}

	// -------------------------------------------------------------------------
	// api.mux.com

	/** The Worker's own calls: request.url is the original https://api.mux.com/video/v1/... URL. */
	async handleApi(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (!url.pathname.startsWith(`${MUX_API_PREFIX}/`)) return muxError(404, "not_found", "Not found.");
		const parts = url.pathname
			.slice(MUX_API_PREFIX.length + 1)
			.split("/")
			.map(decodeURIComponent);
		const method = request.method.toUpperCase();
		try {
			if (parts[0] !== "assets") return muxError(404, "not_found", "Not found.");
			const [, id, sub, trackId, action] = parts;
			if (!id) {
				if (method === "POST") return await this.createAsset(request);
				return muxError(405, "invalid_parameters", "Listing assets isn't supported locally.");
			}
			const asset = this.store.get(id);
			if (!asset) return muxError(404, "not_found", "Asset not found.");
			if (sub === undefined) {
				if (method === "GET") return json(200, { data: this.assetObject(asset) });
				if (method === "DELETE") {
					await this.deleteAsset(id);
					return new Response(null, { status: 204 });
				}
			} else if (sub === "input-info" && method === "GET") {
				return json(200, { data: this.inputInfo(asset) });
			} else if (sub === "tracks" && trackId && action === "generate-subtitles" && method === "POST") {
				return await this.generateSubtitles(asset, trackId, request);
			} else if (sub === "shots") {
				// Shot detection isn't emulated; the Worker reads 404 as "never requested".
				return muxError(404, "not_found", "Shots not found.");
			}
			return muxError(404, "not_found", "Not found.");
		} catch (error) {
			this.log("error", "mux emulator api failed", { path: url.pathname, error });
			return muxError(500, "internal_error", "The local Mux emulator failed.");
		}
	}

	private async createAsset(request: Request): Promise<Response> {
		const body = (await request.json().catch(() => null)) as {
			inputs?: { url?: unknown; generated_subtitles?: { language_code?: unknown; name?: unknown }[] }[];
			passthrough?: unknown;
			max_resolution_tier?: unknown;
			video_quality?: unknown;
		} | null;
		const input = Array.isArray(body?.inputs) ? body.inputs[0] : undefined;
		if (typeof input?.url !== "string" || !input.url) {
			return muxError(400, "invalid_parameters", "inputs[0].url is required.");
		}
		const subtitles = (Array.isArray(input.generated_subtitles) ? input.generated_subtitles : [])
			.filter((s) => typeof s.language_code === "string")
			.map((s) => ({
				language_code: String(s.language_code),
				name: typeof s.name === "string" ? s.name : `${s.language_code} (generated)`,
			}));
		const record: AssetRecord = {
			id: randomId(32),
			playbackId: randomId(32),
			status: "preparing",
			passthrough: typeof body?.passthrough === "string" ? body.passthrough : null,
			createdAt: Date.now(),
			inputUrl: input.url,
			inputPath: null,
			sizeBytes: null,
			maxResolutionTier: typeof body?.max_resolution_tier === "string" ? body.max_resolution_tier : null,
			videoQuality: typeof body?.video_quality === "string" ? body.video_quality : null,
			generatedSubtitles: subtitles,
			probe: null,
			playback: null,
			tracks: [],
			error: null,
			webhookDelivered: false,
		};
		this.store.put(record);
		void this.ingest(record.id);
		return json(201, { data: this.assetObject(record) });
	}

	private inputInfo(asset: AssetRecord): unknown[] {
		const probe = asset.probe;
		if (!probe) return [];
		const tracks: Record<string, unknown>[] = [];
		if (probe.video) {
			tracks.push({
				type: "video",
				duration: probe.durationSeconds ?? undefined,
				encoding: probe.video.codec,
				width: probe.video.width,
				height: probe.video.height,
				frame_rate: probe.video.frameRate ?? undefined,
				pixel_format: probe.video.pixFmt ?? undefined,
			});
		}
		for (const audio of probe.audio) {
			tracks.push({
				type: "audio",
				duration: probe.durationSeconds ?? undefined,
				encoding: audio.codec,
				channels: audio.channels ?? undefined,
				sample_rate: audio.sampleRate ?? undefined,
			});
		}
		return [
			{
				settings: { url: asset.inputUrl },
				file: { container_format: probe.containerFormat, tracks },
			},
		];
	}

	private async deleteAsset(id: string): Promise<void> {
		const job = this.hlsJobs.get(id);
		if (job) {
			job.cancelled = true;
			for (const child of job.children) child.kill("SIGKILL");
			this.hlsJobs.delete(id);
		}
		if (this.whisper.run?.assetId === id)
			for (const child of this.whisper.run.children) child.kill("SIGKILL");
		this.store.delete(id);
		await Promise.all(
			(["frames", "storyboards", "hls", "transcripts"] as const).map((k) =>
				rm(join(this.cache[k], id), { recursive: true, force: true }),
			),
		);
	}

	private async generateSubtitles(asset: AssetRecord, trackId: string, request: Request): Promise<Response> {
		if (asset.status !== "ready") return muxError(400, "invalid_parameters", "The asset isn't ready yet.");
		const audio = asset.tracks.find((t) => t.id === trackId);
		if (!audio) return muxError(404, "not_found", "Track not found.");
		if (audio.type !== "audio") return muxError(400, "invalid_parameters", "Subtitles need an audio track.");
		if (!this.canTranscribe) {
			return muxError(
				400,
				"invalid_parameters",
				this.opts.tools.whisper
					? "Generated subtitles need ffmpeg, which isn't installed."
					: "Generated subtitles need whisper, which isn't installed.",
			);
		}
		const existing = asset.tracks.find(
			(t) =>
				t.type === "text" &&
				t.textSource === "generated_vod" &&
				(t.status === "preparing" || t.status === "ready"),
		);
		if (existing) return muxError(400, "invalid_parameters", "This asset already has generated subtitles.");
		const body = (await request.json().catch(() => null)) as {
			generated_subtitles?: { language_code?: unknown; name?: unknown }[];
		} | null;
		const requested = Array.isArray(body?.generated_subtitles) ? body.generated_subtitles[0] : undefined;
		const track: TrackRecord = {
			id: randomId(32),
			type: "text",
			status: "preparing",
			textSource: "generated_vod",
			languageCode: typeof requested?.language_code === "string" ? requested.language_code : "en",
			name: typeof requested?.name === "string" ? requested.name : "English (generated)",
			primary: false,
			createdAt: Date.now(),
		};
		const updated = this.update(asset.id, (a) => ({ ...a, tracks: [...a.tracks, track] }));
		if (!updated) return muxError(404, "not_found", "Asset not found.");
		enqueueTranscript(this.context, asset.id, track.id);
		return json(201, { data: [this.trackObject(updated, track)] });
	}

	// -------------------------------------------------------------------------
	// Ingest

	private async ingest(id: string): Promise<void> {
		if (this.ingesting.has(id)) return;
		this.ingesting.add(id);
		try {
			const finish = async (patch: (a: AssetRecord) => AssetRecord) => {
				const current = this.store.get(id);
				if (!current) return;
				await this.sleep(current.createdAt + (this.opts.minReadyDelayMs ?? 1500) - Date.now());
				if (this.update(id, patch)) await this.deliverAssetWebhook(id);
			};
			const fail = (type: string, message: string) => {
				this.log("warn", "mux emulator asset errored", { id, type, message });
				return finish((a) => ({ ...a, status: "errored", error: { type, messages: [message] } }));
			};

			const asset = this.store.get(id);
			if (!asset || asset.status !== "preparing") return;
			let input: { path: string; sizeBytes: number } | null = null;
			if (asset.inputPath && existsSync(asset.inputPath)) {
				input = { path: asset.inputPath, sizeBytes: asset.sizeBytes ?? 0 };
			} else {
				input = await this.opts.resolveInput(asset.inputUrl).catch((error: unknown) => {
					this.log("warn", "mux emulator resolveInput failed", { id, error });
					return null;
				});
			}
			if (!input) return await fail("invalid_input", "The input file could not be found.");
			const { path, sizeBytes } = input;
			this.update(id, (a) => ({ ...a, inputPath: path, sizeBytes }));
			const ffprobe = this.opts.tools.ffprobe;
			if (!ffprobe) {
				return await fail(
					"invalid_input",
					"ffprobe isn't installed, so Kinema Desktop can't read this video.",
				);
			}
			let probe: ProbeInfo;
			const started = Date.now();
			try {
				probe = await probeFile(ffprobe, path, this.children);
			} catch (error) {
				if (this.closed) return;
				const detail = error instanceof Error ? error.message : String(error);
				return await fail("invalid_input", `The input file couldn't be read: ${detail}`);
			}
			this.log("info", "mux emulator probed input", { id, ms: Date.now() - started });
			if (!probe.video) return await fail("invalid_input", "The input file has no video track.");

			const now = Date.now();
			const tracks: TrackRecord[] = [
				{
					id: randomId(32),
					type: "video",
					status: null,
					textSource: null,
					languageCode: null,
					name: null,
					primary: false,
					createdAt: now,
				},
			];
			if (probe.audio.length > 0) {
				tracks.push({
					id: randomId(32),
					type: "audio",
					status: "ready",
					textSource: null,
					languageCode: null,
					name: null,
					primary: true,
					createdAt: now,
				});
			}
			// Mux adds the requested generated tracks at ingest; `skipped` when there's no audio.
			// Without whisper there's no track, so a later generate-subtitles gets a 400.
			for (const s of asset.generatedSubtitles) {
				if (probe.audio.length > 0 && !this.canTranscribe) continue;
				tracks.push({
					id: randomId(32),
					type: "text",
					status: probe.audio.length > 0 ? "preparing" : "skipped",
					textSource: "generated_vod",
					languageCode: s.language_code,
					name: s.name,
					primary: false,
					createdAt: now,
				});
			}
			await finish((a) => ({
				...a,
				status: "ready",
				probe,
				playback: decidePlayback(probe),
				tracks,
				sizeBytes: a.sizeBytes || probe.sizeBytes,
			}));
			for (const t of tracks) if (t.status === "preparing") enqueueTranscript(this.context, id, t.id);
		} finally {
			this.ingesting.delete(id);
		}
	}

	/** Signs `${t}.${body}` with the webhook secret, as Mux does. */
	private signedWebhook(body: string): Request {
		const t = Math.floor(Date.now() / 1000);
		const v1 = createHmac("sha256", this.opts.webhookSecret).update(`${t}.${body}`).digest("hex");
		return new Request(WEBHOOK_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json", "mux-signature": `t=${t},v1=${v1}` },
			body,
		});
	}

	private async deliverAssetWebhook(id: string): Promise<void> {
		const delays = this.opts.webhookRetryDelaysMs ?? [0, 2_000, 5_000, 15_000, 60_000];
		for (const [attempt, wait] of delays.entries()) {
			await this.sleep(wait);
			const asset = this.store.get(id);
			if (this.closed || !asset || asset.status === "preparing") return;
			const type = asset.status === "ready" ? "video.asset.ready" : "video.asset.errored";
			const body = JSON.stringify({
				type,
				id: randomUUID(),
				object: { type: "asset", id },
				environment: { name: "Kinema Desktop", id: "local" },
				created_at: new Date().toISOString(),
				attempts: [],
				data: this.assetObject(asset),
			});
			try {
				const response = await this.opts.deliverWebhook(this.signedWebhook(body));
				if (response.ok) {
					this.update(id, (a) => ({ ...a, webhookDelivered: true }));
					return;
				}
				this.log("warn", "mux emulator webhook rejected", { id, type, attempt, status: response.status });
			} catch (error) {
				this.log("warn", "mux emulator webhook failed", { id, type, attempt, error });
			}
		}
		this.log("error", "mux emulator webhook gave up", { id });
	}

	// -------------------------------------------------------------------------
	// image.mux.com

	private verify(url: URL, aud: PlaybackAudience, playbackId: string): PlaybackClaims | Response {
		const check = verifyPlaybackToken(url.searchParams.get("token"), this.key, { aud, playbackId });
		if (!check.ok) return muxError(403, "forbidden", `Invalid playback token (${check.reason}).`);
		return check.claims;
	}

	/** A ready asset with a probe and its input on disk, or the Mux-style error response. */
	private readyAsset(playbackId: string): (AssetRecord & { probe: ProbeInfo; inputPath: string }) | Response {
		const asset = this.store.getByPlaybackId(playbackId);
		if (!asset) return muxError(404, "not_found", "Playback ID not found.");
		if (asset.status !== "ready" || !asset.probe || !asset.inputPath) {
			return muxError(412, "not_ready", "The asset isn't ready.");
		}
		return asset as AssetRecord & { probe: ProbeInfo; inputPath: string };
	}

	/** Signed image URLs: "/<pid>/thumbnail.jpg|png|webp", "/<pid>/storyboard.jpg|png|webp|vtt". */
	handleImage(request: Request, path: string): Promise<Response> {
		return handleImage(this.context, request, path);
	}

	// -------------------------------------------------------------------------
	// stream.mux.com

	/** "/<pid>.m3u8", "/<pid>/hls/<segment>", "/<pid>/source", "/<pid>/text/<trackId>.vtt|.txt"; token aud v. */
	handleStream(request: Request, path: string): Promise<Response> {
		return handleStream(this.context, request, path);
	}

	/** For the desktop window: the file itself when Chromium plays it, else the local HLS review copy. */
	playback(playbackId: string): Promise<LocalPlayback | null> {
		return playback(this.context, playbackId);
	}

	/** Kills child processes (ffmpeg, whisper) and closes the database. */
	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		this.abort.abort();
		const all = [...this.children, ...[...this.hlsJobs.values()].flatMap((j) => [...j.children])];
		if (this.whisper.run) all.push(...this.whisper.run.children);
		for (const job of this.hlsJobs.values()) job.cancelled = true;
		await Promise.all(
			all.map(
				(child) =>
					new Promise<void>((resolve) => {
						if (child.exitCode !== null || child.signalCode !== null) return resolve();
						const timer = setTimeout(() => {
							child.kill("SIGKILL");
							resolve();
						}, 2_000);
						child.once("close", () => {
							clearTimeout(timer);
							resolve();
						});
						child.kill("SIGTERM");
					}),
			),
		);
		this.store.close();
	}
}
