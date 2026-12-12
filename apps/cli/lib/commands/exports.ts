// Exports: clip (a time range as a file: a review MP4 cut by Mux, or the
// original's range copied out with the local ffmpeg) and timeline (a video's
// comments out as NLE markers; an edit's OTIO or EDL in, as links to the raw
// clips it used). Also the shared writer for timeline-shaped downloads.

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import type { z } from "zod";
import {
	CLIP_SOURCES,
	type Clip,
	type ClipDeleteResult,
	createClipBody,
	TIMELINE_EXPORT_FORMATS,
	TIMELINE_IMPORT_FORMATS,
	timelineImportBody,
	type timelineImportResultSchema,
} from "#shared/schemas/storage.ts";
import type { KinemaApi } from "../api.ts";
import { str, validated } from "../bodies.ts";
import type { Ctx } from "../context.ts";
import { downloadResumable } from "../download.ts";
import { ConflictError, UsageError } from "../errors.ts";
import { emitJson, endStatus, formatBytes, formatPercent, formatTable, out, status } from "../format.ts";
import { formatClock } from "../timecode.ts";
import { timesFor } from "./browse.ts";

const enc = encodeURIComponent;

/** A flag that must be one of `allowed` (usage error otherwise); undefined when absent. */
export function choice<T extends string>(
	ctx: Ctx,
	flag: string,
	allowed: readonly T[],
	command: string,
): T | undefined {
	const value = str(ctx.values, flag);
	if (value === undefined) return undefined;
	if (!(allowed as readonly string[]).includes(value)) {
		throw new UsageError(`--${flag} must be ${allowed.join(", ")}`, command);
	}
	return value as T;
}

function isDirectory(path: string): boolean {
	return existsSync(path) && statSync(path).isDirectory();
}

/** `-o` as a file path; a directory (or a path ending in /) gets `filename` inside it. */
function outputPath(flag: string, filename: string): string {
	return flag.endsWith("/") || isDirectory(flag) ? join(resolve(flag), filename) : resolve(flag);
}

function dispositionFilename(res: Response): string | null {
	const match = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "");
	return match?.[1] ? basename(match[1]) : null;
}

/**
 * A timeline download (OTIO, EDL, FCPXML, CSV...): to `-o <file>` when given,
 * else to stdout as is. With --json and no file, stdout is
 * `{format, filename, content}` (content parsed for OTIO).
 */
export async function emitTimeline(
	ctx: Ctx,
	res: Response,
	format: string,
	outFlag: string | undefined,
	fallbackName: string,
): Promise<void> {
	const text = await res.text();
	const filename = dispositionFilename(res) ?? fallbackName;
	if (outFlag !== undefined) {
		const path = outputPath(outFlag, filename);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, text);
		const bytes = Buffer.byteLength(text);
		ctx.result({ format, filename, path, bytes }, () => out(`saved ${path} (${formatBytes(bytes)})`));
		return;
	}
	if (ctx.json) {
		emitJson({ format, filename, content: format === "otio" ? JSON.parse(text) : text });
		return;
	}
	process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
}

/** GET for a non-JSON body (EDL, CSV, XML); errors still come back as JSON. */
export function getText(api: KinemaApi, path: string, query: Record<string, string | undefined>) {
	return api.send("GET", `/api${path}`, { query, headers: { accept: "*/*" } });
}

// ---------------------------------------------------------------------------
// clip

const CLIP_WAIT_MS = 15 * 60_000;

async function getClip(api: KinemaApi, clipId: string): Promise<Clip> {
	return (await api.call<{ clip: Clip }>("GET", `/api/clips/${enc(clipId)}`)).clip;
}

function clipLine(c: Clip): string {
	const size = c.sizeBytes === null ? "" : `, ${formatBytes(c.sizeBytes)}`;
	return `${c.id}  ${c.source}  ${formatClock(c.start)}–${formatClock(c.end)}  ${c.status}${size}${c.filename ? `  ${c.filename}` : ""}`;
}

/** Copies the range out of the original's signed URL; ffmpeg range-reads only what it needs. */
async function copyOriginalRange(c: Clip, url: string, target: string): Promise<void> {
	const args = [
		"ffmpeg",
		"-hide_banner",
		"-loglevel",
		"error",
		"-nostdin",
		"-ss",
		String(c.start),
		"-to",
		String(c.end),
		"-i",
		url,
		"-map",
		"0:v",
		"-map",
		"0:a?",
		"-c",
		"copy",
		target,
	];
	let proc: ReturnType<typeof Bun.spawn>;
	try {
		proc = Bun.spawn(args, { stdout: "ignore", stderr: "pipe" });
	} catch {
		throw new Error(
			`ffmpeg is needed to copy a range of the original (brew install ffmpeg); or run the clip's own command: ${c.original?.ffmpeg ?? ""}`,
		);
	}
	const [stderr, code] = await Promise.all([new Response(proc.stderr as ReadableStream).text(), proc.exited]);
	if (code !== 0) throw new Error(`ffmpeg failed (${code}): ${stderr.trim().slice(-800)}`);
}

/**
 * `kinema clip rm <clipId> [--dry-run]`: deletes an exported clip (a review
 * clip's Mux MP4 with it; an original clip only points into the original,
 * which is never touched).
 */
async function removeClip(ctx: Ctx, args: string[]): Promise<void> {
	const [clipId, ...extra] = args;
	if (!clipId || extra.length > 0) throw new UsageError("usage: kinema clip rm <clipId> [--dry-run]", "clip");
	const dryRun = ctx.values["dry-run"] === true;
	const api = await ctx.api();
	const res = await api.call<ClipDeleteResult>("DELETE", `/api/clips/${enc(clipId)}`, {
		query: dryRun ? { dryRun: true } : undefined,
	});
	ctx.result(res, () => {
		const what = res.removes.muxAsset ? " and its review MP4" : "";
		out(`${res.dryRun ? "would delete" : "deleted"} ${clipLine(res.clip)}${what}`);
	});
}

/**
 * `kinema clip <video> --in <t> --out <t> [--source review|original] [-o file] [--wait]`.
 * Without -o or --wait it prints the clip (a review clip starts preparing);
 * with either it waits until it is ready and saves it.
 */
export async function clip(ctx: Ctx, args: string[]): Promise<void> {
	if (args[0] === "rm") return await removeClip(ctx, args.slice(1));
	const [videoId, ...extra] = args;
	if (!videoId) throw new UsageError("clip needs a video id", "clip");
	if (extra.length > 0) throw new UsageError(`unexpected arguments: ${extra.join(" ")}`, "clip");
	const inAt = str(ctx.values, "in");
	const outAt = str(ctx.values, "out");
	if (inAt === undefined || outAt === undefined) {
		throw new UsageError("--in <time> and --out <time> are required", "clip");
	}
	const source = choice(ctx, "source", CLIP_SOURCES, "clip") ?? "review";
	const api = await ctx.api();
	const [start, end] = await timesFor(api, videoId, [inAt, outAt]);
	const body = validated(createClipBody, { start, end, source }, "clip");
	const created = await api.call<{ clip: Clip }>("POST", `/api/videos/${enc(videoId)}/clips`, { body });
	const outFlag = str(ctx.values, "output");
	if (outFlag === undefined && ctx.values.wait !== true) {
		ctx.result(created, () => {
			out(clipLine(created.clip));
			if (created.clip.status === "preparing") out("preparing; rerun with --wait (or -o <file>) to save it");
			else if (created.clip.url) out(created.clip.url);
		});
		return;
	}
	let current = created.clip;
	const startedAt = Date.now();
	for (let attempt = 1; current.status === "preparing"; attempt++) {
		const waited = Date.now() - startedAt;
		if (waited > CLIP_WAIT_MS) {
			throw new Error(`clip ${current.id} is still preparing after ${Math.round(waited / 60_000)} min`);
		}
		status(`clip  ${current.id}  preparing (${Math.round(waited / 1000)} s)`);
		await Bun.sleep(Math.min(1000 * attempt, 5000));
		current = await getClip(api, current.id);
	}
	endStatus();
	if (current.status !== "ready" || !current.url) {
		throw new Error(`clip ${current.id} is ${current.status}${current.error ? `: ${current.error}` : ""}`);
	}
	const filename = basename(current.filename ?? `${current.id}.mp4`);
	const target = outFlag === undefined ? resolve(filename) : outputPath(outFlag, filename);
	if (existsSync(target)) {
		throw new ConflictError(`${target} already exists; remove it or pass -o <another path>`);
	}
	mkdirSync(dirname(target), { recursive: true });
	if (current.source === "original") {
		await copyOriginalRange(current, current.url, target);
	} else {
		let firstUrl: string | null = current.url;
		await downloadResumable({
			path: target,
			url: async () => {
				const url = firstUrl ?? (await getClip(api, current.id)).url;
				firstUrl = null;
				if (!url) throw new Error(`clip ${current.id} has no URL any more`);
				return url;
			},
			onProgress: ({ bytes, totalBytes }) =>
				status(
					`clip  ${filename}  ${formatBytes(bytes)}` +
						(totalBytes ? ` / ${formatBytes(totalBytes)}  ${formatPercent(bytes / totalBytes)}` : ""),
				),
		});
		endStatus();
	}
	const bytes = statSync(target).size;
	ctx.result({ clip: current, path: target, bytes }, () => out(`saved ${target} (${formatBytes(bytes)})`));
}

// ---------------------------------------------------------------------------
// timeline

type ImportResult = z.infer<typeof timelineImportResultSchema>;

const TIMELINE_STATUSES = ["all", "open", "resolved"] as const;

/**
 * `kinema timeline export <video> [--format f] [--status all|open|resolved] [-o file]`
 * `kinema timeline import <video> <file> [--format otio|edl] [--mode add|replace] [--dry-run]`
 */
export async function timeline(ctx: Ctx, args: string[]): Promise<void> {
	const [sub, videoId, file, ...extra] = args;
	if ((sub !== "export" && sub !== "import") || !videoId) {
		throw new UsageError("usage: kinema timeline export|import <videoId> ...", "timeline");
	}
	const api = await ctx.api();
	if (sub === "export") {
		if (file !== undefined)
			throw new UsageError(`unexpected arguments: ${[file, ...extra].join(" ")}`, "timeline");
		const format = choice(ctx, "format", TIMELINE_EXPORT_FORMATS, "timeline") ?? "otio";
		const which = choice(ctx, "status", TIMELINE_STATUSES, "timeline");
		const res = await getText(api, `/videos/${enc(videoId)}/timeline`, { format, status: which });
		await emitTimeline(ctx, res, format, str(ctx.values, "out"), `${videoId}.${format}`);
		return;
	}
	if (!file) throw new UsageError("timeline import needs a file (.otio or .edl)", "timeline");
	if (extra.length > 0) throw new UsageError(`unexpected arguments: ${extra.join(" ")}`, "timeline");
	if (!existsSync(file)) throw new UsageError(`no such file: ${file}`, "timeline");
	const fromExt = extname(file).slice(1).toLowerCase();
	const format =
		choice(ctx, "format", TIMELINE_IMPORT_FORMATS, "timeline") ??
		(TIMELINE_IMPORT_FORMATS as readonly string[]).find((f) => f === fromExt);
	if (!format) throw new UsageError("pass --format otio|edl (the file's extension doesn't say)", "timeline");
	const body = validated(
		timelineImportBody,
		{
			format,
			content: readFileSync(file, "utf8"),
			mode: choice(ctx, "mode", ["add", "replace"], "timeline"),
		},
		"timeline",
	);
	const dryRun = ctx.values["dry-run"] === true;
	const res = await api.call<ImportResult>("POST", `/api/videos/${enc(videoId)}/timeline`, {
		body,
		query: { dryRun: dryRun || undefined },
	});
	ctx.result(res, () => printImport(res, body.mode));
}

function printImport(res: ImportResult, mode: string): void {
	const name = (c: ImportResult["matched"][number]["clip"]) => c.name ?? c.filename ?? c.reel ?? "(unnamed)";
	out(`matched ${res.matched.length}, unmatched ${res.unmatched.length}`);
	for (const line of formatTable(
		res.matched.map((m) => [
			"  ",
			name(m.clip),
			"->",
			m.video.id,
			m.video.title,
			`${formatClock(m.sourceInSeconds)}–${formatClock(m.sourceOutSeconds)}`,
			m.matchedBy,
		]),
	))
		out(line);
	for (const u of res.unmatched) {
		const candidates = u.candidateIds.length > 0 ? ` (candidates: ${u.candidateIds.join(", ")})` : "";
		out(`  unmatched ${name(u.clip)} ${u.clip.sourceIn}-${u.clip.sourceOut}: ${u.reason}${candidates}`);
	}
	for (const w of res.warnings) out(`  warning: ${w}`);
	out(
		res.applied
			? `links ${mode === "add" ? "added" : "replaced"}: the cut is linked to ${res.links.length} video${res.links.length === 1 ? "" : "s"}`
			: "dry run; links unchanged",
	);
}
