// Media: frame, frames, transcript, download. Images and files come from
// short-lived signed URLs; the API key is never sent to them.

import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { FILE_ROLES, type FileRole, type FrameResponse, type TranscriptResponse } from "#shared/contract.ts";
import { formatFullTimecode } from "#shared/timecode.ts";
import type { KinemaApi } from "../api.ts";
import { int, str } from "../bodies.ts";
import type { Ctx } from "../context.ts";
import { downloadResumable, partialPath } from "../download.ts";
import { ConflictError, NotFoundError, UsageError } from "../errors.ts";
import { endStatus, formatBytes, formatPercent, out, status, warn } from "../format.ts";
import { formatClock } from "../timecode.ts";
import { timeFor } from "./browse.ts";

function videoArg(args: string[], command: string): string {
	const [id, ...extra] = args;
	if (!id) throw new UsageError(`${command} needs a video id`, command);
	if (extra.length > 0) throw new UsageError(`unexpected arguments: ${extra.join(" ")}`, command);
	return id;
}

function isDirectory(path: string): boolean {
	return existsSync(path) && statSync(path).isDirectory();
}

function imageExtension(contentType: string, url: string): string {
	if (contentType.includes("png")) return ".png";
	if (contentType.includes("webp")) return ".webp";
	if (contentType.includes("jpeg") || contentType.includes("jpg")) return ".jpg";
	const fromUrl = extname(new URL(url).pathname);
	return fromUrl || ".jpg";
}

/** Fetches a signed image URL to `path` (a directory gets `<stem><ext>` in it). Returns the file path. */
async function saveImage(url: string, path: string, stem: string): Promise<string> {
	const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
	if (!res.ok) throw new Error(`fetching the image failed: HTTP ${res.status}`);
	const target =
		path.endsWith("/") || isDirectory(path)
			? join(path, `${stem}${imageExtension(res.headers.get("content-type") ?? "", url)}`)
			: path;
	mkdirSync(dirname(target), { recursive: true });
	writeFileSync(target, new Uint8Array(await res.arrayBuffer()));
	return target;
}

const widthOf = (ctx: Ctx, command: string) => int(ctx.values, "width", command);

export async function frame(ctx: Ctx, args: string[]): Promise<void> {
	const id = videoArg(args, "frame");
	const at = str(ctx.values, "at");
	if (at === undefined) throw new UsageError("--at <time> is required", "frame");
	const api = await ctx.api();
	const t = await timeFor(api, id, at);
	const [res] = (await api.frames(id, { t, width: widthOf(ctx, "frame") })).frames;
	if (!res) throw new NotFoundError(`no frame at ${at}`);
	const outPath = str(ctx.values, "out");
	const path = outPath
		? await saveImage(res.url, resolve(outPath), `frame-${res.timeSeconds.toFixed(3)}s`)
		: null;
	ctx.result({ ...res, path }, () => out(path ?? res.url));
}

export async function frames(ctx: Ctx, args: string[]): Promise<void> {
	const id = videoArg(args, "frames");
	const count = int(ctx.values, "count", "frames") ?? 12;
	if (count < 1 || count > 60) throw new UsageError("--count must be 1 to 60", "frames");
	const api = await ctx.api();
	const res = await api.frames(id, { count, width: widthOf(ctx, "frames") });
	const outDir = str(ctx.values, "out");
	let result: (FrameResponse & { path: string | null })[] = res.frames.map((f) => ({ ...f, path: null }));
	if (outDir) {
		const dir = resolve(outDir);
		mkdirSync(dir, { recursive: true });
		const pad = String(res.frames.length).length;
		// Four at a time: enough to be quick, few enough not to trip rate limits on the image host.
		const queue = [...result.entries()];
		const saved = [...result];
		await Promise.all(
			Array.from({ length: Math.min(4, queue.length) }, async () => {
				for (let next = queue.shift(); next; next = queue.shift()) {
					const [i, f] = next;
					const stem = `frame-${String(i + 1).padStart(pad, "0")}-${f.timeSeconds.toFixed(3)}s`;
					saved[i] = { ...f, path: await saveImage(f.url, `${dir}/`, stem) };
				}
			}),
		);
		result = saved;
	}
	ctx.result({ frames: result }, () => {
		for (const f of result) out(`${formatClock(f.timeSeconds)}  ${f.path ?? f.url}`);
	});
}

export function transcriptAsVtt(t: TranscriptResponse): string {
	const cues = t.cues.map(
		(c) => `${formatFullTimecode(c.start, null)} --> ${formatFullTimecode(c.end, null)}\n${c.text}`,
	);
	return `WEBVTT\n\n${cues.join("\n\n")}${cues.length ? "\n" : ""}`;
}

export function transcriptAsText(t: TranscriptResponse): string {
	if (t.cues.length === 0) return t.text ? `${t.text}\n` : "";
	return `${t.cues.map((c) => `[${formatClock(c.start)}] ${c.text}`).join("\n")}\n`;
}

export async function transcript(ctx: Ctx, args: string[]): Promise<void> {
	const id = videoArg(args, "transcript");
	const format = str(ctx.values, "format") ?? (ctx.json ? "json" : "text");
	if (!["text", "vtt", "json"].includes(format))
		throw new UsageError("--format must be text, vtt or json", "transcript");
	const res = await (await ctx.api()).transcript(id);
	if (ctx.json || format === "json") {
		ctx.result(res, () => out(JSON.stringify(res, null, 2)));
		return;
	}
	if (res.status !== "ready") {
		warn(
			res.status === "preparing"
				? "the transcript is still being prepared; try again in a minute"
				: "this video has no transcript (no speech, or transcription is not available for it)",
		);
		return;
	}
	process.stdout.write(format === "vtt" ? transcriptAsVtt(res) : transcriptAsText(res));
}

/** The original when it is uploaded, else the review copy (v2 makes the caller choose). */
async function defaultRole(api: KinemaApi, videoId: string): Promise<FileRole> {
	const { video } = await api.getVideo(videoId);
	if (video.source.status === "ready") return "source";
	if (video.proxy.status === "ready") return "proxy";
	throw new ConflictError(
		`video ${videoId} has no uploaded file yet (source ${video.source.status}, proxy ${video.proxy.status})`,
	);
}

export async function download(ctx: Ctx, args: string[]): Promise<void> {
	const id = videoArg(args, "download");
	const role = str(ctx.values, "role");
	if (role !== undefined && !(FILE_ROLES as readonly string[]).includes(role)) {
		throw new UsageError(`--role must be ${FILE_ROLES.join(" or ")}`, "download");
	}
	const api = await ctx.api();
	const chosen = (role as FileRole | undefined) ?? (await defaultRole(api, id));
	const first = await api.download(id, chosen);
	const outFlag = str(ctx.values, "out");
	const filename = basename(first.filename) || `${id}.mp4`;
	const target =
		outFlag === undefined
			? resolve(filename)
			: outFlag.endsWith("/") || isDirectory(outFlag)
				? join(resolve(outFlag), filename)
				: resolve(outFlag);
	if (existsSync(target)) {
		throw new ConflictError(`${target} already exists; remove it or pass --out <another path>`);
	}
	mkdirSync(join(target, ".."), { recursive: true });
	if (existsSync(partialPath(target))) out(`resuming ${basename(target)}`);
	let firstUrl: string | null = first.url;
	const result = await downloadResumable({
		path: target,
		url: async () => {
			const url = firstUrl ?? (await api.download(id, chosen)).url;
			firstUrl = null;
			return url;
		},
		onProgress: ({ bytes, totalBytes }) =>
			status(
				`download  ${basename(target)}  ${formatBytes(bytes)}` +
					(totalBytes ? ` / ${formatBytes(totalBytes)}  ${formatPercent(bytes / totalBytes)}` : ""),
			),
	});
	endStatus();
	const data = { ...result, filename: first.filename, role: chosen };
	ctx.result(data, () => out(`saved ${result.path} (${formatBytes(result.bytes)})`));
}
