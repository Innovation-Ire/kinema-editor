// image.mux.com for the Mux emulator (emulator.ts): signed thumbnails and
// storyboards (an image and its VTT), made with ffmpeg from the input file
// and cached on disk under cache/frames and cache/storyboards. The emulator
// owns the state; these functions get it through ImagesContext.
import type { ChildProcess } from "node:child_process";
import { copyFile, mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { ToolPaths } from "../types.ts";
import { type Log, muxError, randomId } from "./common.ts";
import type { PlaybackAudience, PlaybackClaims } from "./jwt.ts";
import {
	frameArgs,
	type ImageFormat,
	type Limiter,
	type ProbeInfo,
	runTool,
	storyboardLayout,
	storyboardVtt,
	tileArgs,
} from "./media.ts";
import type { AssetRecord } from "./store.ts";

export type ImagesContext = {
	tools: ToolPaths;
	cache: { frames: string; storyboards: string; tmp: string };
	/** Every ffmpeg the emulator runs, so close() can kill them. */
	children: Set<ChildProcess>;
	/** At most four image builds at once. */
	images: Limiter;
	/** Cache files being built, so concurrent requests share one build. */
	inflight: Map<string, Promise<Buffer>>;
	log: Log;
	verify(url: URL, aud: PlaybackAudience, playbackId: string): PlaybackClaims | Response;
	readyAsset(playbackId: string): (AssetRecord & { probe: ProbeInfo; inputPath: string }) | Response;
};

function num(value: unknown): number | null {
	const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
	return typeof n === "number" && Number.isFinite(n) ? n : null;
}

function imageResponse(bytes: Buffer, format: ImageFormat): Response {
	return new Response(new Uint8Array(bytes), {
		status: 200,
		headers: {
			"Content-Type": format === "png" ? "image/png" : "image/jpeg",
			"Content-Length": String(bytes.length),
			"Cache-Control": "private, max-age=86400",
		},
	});
}

/** Signed image URLs: "/<pid>/thumbnail.jpg|png|webp", "/<pid>/storyboard.jpg|png|webp|vtt". */
export async function handleImage(ctx: ImagesContext, request: Request, path: string): Promise<Response> {
	const url = new URL(request.url);
	const match = /^\/([^/]+)\/(thumbnail|storyboard)\.(jpg|jpeg|png|webp|vtt)$/.exec(path);
	if (!match) return muxError(404, "not_found", "Not found.");
	const [, playbackId = "", kind, ext] = match;
	if (kind === "thumbnail" && ext === "vtt") return muxError(404, "not_found", "Not found.");
	const claims = ctx.verify(url, kind === "thumbnail" ? "t" : "s", playbackId);
	if (claims instanceof Response) return claims;
	const asset = ctx.readyAsset(playbackId);
	if (asset instanceof Response) return asset;
	if (!ctx.tools.ffmpeg) return muxError(503, "unavailable", "ffmpeg isn't installed.");
	// No webp encoder in a stock ffmpeg: webp requests (Mux Player's) get a JPEG, labelled as one.
	const format: ImageFormat = ext === "png" ? "png" : "jpg";
	try {
		if (kind === "thumbnail") {
			const param = (name: string) => num(claims[name]) ?? num(url.searchParams.get(name));
			const bytes = await thumbnail(ctx, asset, param("time"), param("width"), param("height"), format);
			return imageResponse(bytes, format);
		}
		if (ext === "vtt") {
			const image = new URL(url);
			image.pathname = url.pathname.replace(
				/storyboard\.vtt$/,
				`storyboard.${url.searchParams.get("format") === "png" ? "png" : "jpg"}`,
			);
			image.search = "";
			image.searchParams.set("token", url.searchParams.get("token") ?? "");
			const vtt = storyboardVtt(
				storyboardLayout(asset.probe),
				asset.probe.durationSeconds ?? 0,
				image.toString(),
			);
			return new Response(vtt, {
				headers: { "Content-Type": "text/vtt; charset=utf-8", "Cache-Control": "private, max-age=86400" },
			});
		}
		return imageResponse(await storyboard(ctx, asset, format), format);
	} catch (error) {
		ctx.log("error", "mux emulator image failed", { path, error });
		return muxError(500, "internal_error", "Couldn't make the image.");
	}
}

/** Deduplicates concurrent builds of the same cache file. */
function cached(ctx: ImagesContext, file: string, build: () => Promise<void>): Promise<Buffer> {
	const pending = ctx.inflight.get(file);
	if (pending) return pending;
	const task = (async () => {
		try {
			return await readFile(file);
		} catch {
			await mkdir(dirname(file), { recursive: true });
			await build();
			return await readFile(file);
		}
	})().finally(() => ctx.inflight.delete(file));
	ctx.inflight.set(file, task);
	return task;
}

/** One frame into `file` (atomically); retries earlier when a seek near the end yields nothing. */
async function grabFrame(
	ctx: ImagesContext,
	asset: AssetRecord & { probe: ProbeInfo; inputPath: string },
	time: number,
	box: { width: number | null; height: number | null; pad?: boolean },
	format: ImageFormat,
	file: string,
): Promise<boolean> {
	const ffmpeg = ctx.tools.ffmpeg;
	if (!ffmpeg) throw new Error("ffmpeg isn't installed.");
	const tmp = join(dirname(file), `.tmp-${randomId(8)}-${basename(file)}`);
	for (const t of [...new Set([time, Math.max(0, time - 1), 0])]) {
		const result = await ctx.images.run(() =>
			runTool(
				ffmpeg,
				frameArgs({
					input: asset.inputPath,
					output: tmp,
					timeSeconds: t,
					width: box.width,
					height: box.height,
					pad: box.pad,
					format,
					probe: asset.probe,
				}),
				{ timeoutMs: 60_000, children: ctx.children },
			),
		);
		const size = await stat(tmp).then(
			(s) => s.size,
			() => 0,
		);
		if (result.code === 0 && size > 0) {
			await rename(tmp, file);
			return true;
		}
		await rm(tmp, { force: true });
	}
	return false;
}

function thumbnail(
	ctx: ImagesContext,
	asset: AssetRecord & { probe: ProbeInfo; inputPath: string },
	time: number | null,
	width: number | null,
	height: number | null,
	format: ImageFormat,
): Promise<Buffer> {
	const duration = asset.probe.durationSeconds ?? 0;
	const lastFrame = Math.max(0, duration - 1 / (asset.probe.video?.frameRate ?? 25));
	const t = Math.round(Math.min(Math.max(time ?? duration / 2, 0), lastFrame) * 1000) / 1000;
	const clampSize = (n: number | null) => (n === null ? null : Math.min(4096, Math.max(8, Math.round(n))));
	const w = clampSize(width);
	const h = clampSize(height);
	const file = join(ctx.cache.frames, asset.id, `${t.toFixed(3)}_${w ?? "w"}x${h ?? "h"}.${format}`);
	return cached(ctx, file, async () => {
		const started = Date.now();
		if (!(await grabFrame(ctx, asset, t, { width: w, height: h }, format, file))) {
			throw new Error(`ffmpeg produced no frame at ${t}s.`);
		}
		ctx.log("info", "mux emulator thumbnail", { id: asset.id, t, ms: Date.now() - started });
	});
}

function storyboard(
	ctx: ImagesContext,
	asset: AssetRecord & { probe: ProbeInfo; inputPath: string },
	format: ImageFormat,
) {
	const file = join(ctx.cache.storyboards, asset.id, `storyboard.${format}`);
	return cached(ctx, file, async () => {
		const ffmpeg = ctx.tools.ffmpeg;
		if (!ffmpeg) throw new Error("ffmpeg isn't installed.");
		const started = Date.now();
		const layout = storyboardLayout(asset.probe);
		const dir = join(ctx.cache.tmp, `storyboard-${randomId(8)}`);
		await mkdir(dir, { recursive: true });
		try {
			const name = (i: number) => join(dir, `t_${String(i).padStart(3, "0")}.${format}`);
			const box = { width: layout.tileWidth, height: layout.tileHeight, pad: true };
			const grabbed = await Promise.all(
				Array.from({ length: layout.count }, (_, i) =>
					grabFrame(ctx, asset, i * layout.interval, box, format, name(i)),
				),
			);
			// Fill a missing tile with its neighbour so the image2 sequence has no gaps.
			const first = grabbed.indexOf(true);
			if (first < 0) throw new Error("ffmpeg produced no storyboard frames.");
			for (let i = 0; i < layout.count; i++) {
				if (!grabbed[i]) await copyFile(name(i === 0 ? first : i - 1), name(i));
			}
			const tmp = join(dirname(file), `.tmp-${randomId(8)}-${basename(file)}`);
			const pattern = join(dir, `t_%03d.${format}`);
			const result = await runTool(ffmpeg, tileArgs(pattern, layout.columns, layout.rows, tmp, format), {
				timeoutMs: 60_000,
				children: ctx.children,
			});
			if (result.code !== 0) throw new Error(`ffmpeg tile failed: ${result.stderr.trim()}`);
			await rename(tmp, file);
			ctx.log("info", "mux emulator storyboard", {
				id: asset.id,
				tiles: layout.count,
				ms: Date.now() - started,
			});
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
}
