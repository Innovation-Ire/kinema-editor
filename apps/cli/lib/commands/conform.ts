// `kinema conform`: pull a folder's lightweight proxies for offline editing,
// laid out like the Kinema folders, plus a conform map (Avid ALE, CSV or
// JSON) that relinks the edit to the camera originals by file name, reel and
// source timecode. Optionally asks Mux for MP4 proxies of clips that have no
// proxy file (--prepare, costs money), and stamps the camera's start
// timecode onto those renditions with the local ffmpeg (--timecode).

import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
	CONFORM_FORMATS,
	CONFORM_KINDS,
	type ConformClip,
	type ConformMap,
	MAX_CONFORM_CLIPS,
} from "#shared/operations/conform.ts";
import type { KinemaApi } from "../api.ts";
import { str } from "../bodies.ts";
import type { Ctx } from "../context.ts";
import { downloadResumable } from "../download.ts";
import { UsageError } from "../errors.ts";
import { endStatus, formatBytes, out, status, warn } from "../format.ts";
import type { CommandHelp } from "../help.ts";
import { choice } from "./exports.ts";

const enc = encodeURIComponent;

export const CONFORM_HELP: CommandHelp = {
	name: "conform",
	group: "media",
	summary: "Download a folder's proxies and a conform map for offline editing",
	usage: [
		"kinema conform <folderId> [-o dir] [--kind raw|cut|all] [--format ale|csv|json] [--prepare [--wait]] [--timecode] [--originals] [--map-only]",
	],
	options: [
		[
			"-o, --out",
			"directory to save into (default: the folder's name); a rerun skips finished files and resumes",
		],
		["--kind", "raw (default: camera clips), cut (latest version of each cut) or all"],
		["--format", "the conform map: ale (default, Avid/Resolve/Premiere), csv or json"],
		["--prepare", "ask Mux for 720p MP4 proxies of clips without one (costs money; needs media:process)"],
		["--wait", "with --prepare: wait until Mux has made them, then download them too"],
		["--timecode", "stamp the camera's start timecode onto MP4 renditions with the local ffmpeg"],
		["--originals", "also put signed original URLs in the map (csv and json)"],
		["--map-only", "write the map, skip the proxies"],
	],
	examples: [
		"kinema conform fld_123 -o ~/Edit/Shoot",
		"kinema conform fld_123 --prepare --wait --timecode",
		"kinema conform fld_123 --format csv --originals --map-only -o .",
	],
};

/** Folder names from a map's folderPath, safe for a file system. */
function segments(folderPath: string): string[] {
	return folderPath
		.split("/")
		.map((s) => s.replace(/[\\:*?"<>|]/g, "_").trim())
		.filter((s) => s && s !== "." && s !== "..");
}

const safeName = (name: string) => name.replace(/[\\/:*?"<>|]/g, "_");

/** Every page of the JSON map. */
export async function fetchMap(
	api: KinemaApi,
	folderId: string,
	query: Record<string, string | boolean>,
): Promise<ConformMap> {
	const data: ConformClip[] = [];
	let first: ConformMap | null = null;
	let cursor: string | undefined;
	do {
		const page: ConformMap = await api.call<ConformMap>("GET", `/api/folders/${enc(folderId)}/conform`, {
			query: { ...query, limit: MAX_CONFORM_CLIPS, cursor },
		});
		first ??= page;
		data.push(...page.data);
		cursor = page.nextCursor ?? undefined;
	} while (cursor);
	if (!first) throw new Error("no conform map");
	return { ...first, data, nextCursor: null };
}

/**
 * Pages of a csv or ale map joined into one file: later pages drop their
 * header row (csv) or everything up to their Data line (ale).
 */
export function joinPages(format: "csv" | "ale", pages: readonly string[]): string {
	return pages
		.map((page, i) => {
			if (i === 0) return page;
			if (format === "csv") return page.slice(page.indexOf("\r\n") + 2);
			const data = page.indexOf("\nData\n");
			return data >= 0 ? page.slice(data + "\nData\n".length) : "";
		})
		.join("");
}

async function fetchMapFile(
	api: KinemaApi,
	folderId: string,
	format: "csv" | "ale",
	query: Record<string, string | boolean>,
): Promise<{ filename: string; text: string }> {
	const pages: string[] = [];
	let filename = `conform.${format}`;
	let cursor: string | undefined;
	do {
		const res = await api.send("GET", `/api/folders/${enc(folderId)}/conform`, {
			query: { ...query, format, limit: MAX_CONFORM_CLIPS, cursor },
		});
		const match = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "");
		if (match?.[1]) filename = match[1];
		pages.push(await res.text());
		cursor = res.headers.get("kinema-next-cursor") ?? undefined;
	} while (cursor);
	return { filename, text: joinPages(format, pages) };
}

/** ffmpeg stream copy with a new start timecode; replaces the file. */
async function stampTimecode(ffmpeg: string, path: string, timecode: string): Promise<void> {
	const tmp = `${path}.tc.mp4`;
	const proc = Bun.spawn(
		[ffmpeg, "-v", "error", "-y", "-i", path, "-map", "0", "-c", "copy", "-timecode", timecode, tmp],
		{
			stdout: "ignore",
			stderr: "pipe",
		},
	);
	const code = await proc.exited;
	if (code !== 0) {
		await rm(tmp, { force: true });
		throw new Error(
			`ffmpeg exited ${code}: ${(await new Response(proc.stderr).text()).trim().slice(0, 300)}`,
		);
	}
	await rename(tmp, path);
}

/** `kinema conform <folderId>`. */
export async function conform(ctx: Ctx, args: string[]): Promise<void> {
	const [folderId, ...extra] = args;
	if (!folderId) throw new UsageError("conform needs a folder id", "conform");
	if (extra.length > 0) throw new UsageError(`unexpected arguments: ${extra.join(" ")}`, "conform");
	const kind = choice(ctx, "kind", CONFORM_KINDS, "conform") ?? "raw";
	const format = choice(ctx, "format", CONFORM_FORMATS, "conform") ?? "ale";
	const originals = ctx.values.originals === true;
	const mapOnly = ctx.values["map-only"] === true;
	const api = await ctx.api();

	if (ctx.values.prepare === true) {
		let requested = 0;
		for (;;) {
			const res = await api.call<{ requested: number; remaining: number }>("POST", "/api/conform/proxies", {
				body: { folderId },
			});
			requested += res.requested;
			if (res.remaining === 0 || res.requested === 0) break;
		}
		status(`asked Mux for ${requested} MP4 proxies`);
		if (requested > 0 && ctx.values.wait === true) {
			for (let attempt = 1; attempt <= 120; attempt++) {
				const map = await fetchMap(api, folderId, { kind, urls: false });
				const preparing = map.summary.proxiesPreparing;
				if (preparing === 0) break;
				status(`waiting for ${preparing} proxies from Mux`);
				await Bun.sleep(15_000);
			}
		}
		endStatus();
	}

	const map = await fetchMap(api, folderId, { kind, ...(originals ? { originals: true } : {}) });
	const dir = resolve(str(ctx.values, "out") ?? safeName(map.folder?.name ?? folderId));
	mkdirSync(dir, { recursive: true });

	let mapPath: string;
	if (format === "json") {
		mapPath = join(dir, `${safeName(map.folder?.name ?? "selection")}_conform.json`);
		writeFileSync(mapPath, `${JSON.stringify(map, null, 2)}\n`);
	} else {
		const file = await fetchMapFile(api, folderId, format, {
			kind,
			...(originals ? { originals: true } : {}),
		});
		mapPath = join(dir, safeName(file.filename));
		writeFileSync(mapPath, file.text);
	}

	const ready = map.data.filter((c) => c.proxy.status === "ready" && c.proxy.url && c.proxy.filename);
	const ffmpeg = ctx.values.timecode === true ? Bun.which("ffmpeg") : null;
	if (ctx.values.timecode === true && !ffmpeg)
		warn("--timecode needs ffmpeg on PATH; skipping timecode stamps");
	const saved: { videoId: string; path: string; bytes: number; skipped: boolean }[] = [];
	if (!mapOnly) {
		const totalBytes = ready.reduce((n, c) => n + (c.proxy.sizeBytes ?? 0), 0);
		let doneBytes = 0;
		for (const [i, clip] of ready.entries()) {
			const folder = join(dir, ...segments(clip.folderPath));
			mkdirSync(folder, { recursive: true });
			const path = join(folder, safeName(clip.proxy.filename as string));
			const label = `${i + 1}/${ready.length} ${clip.proxy.filename}`;
			if (
				existsSync(path) &&
				(clip.proxy.sizeBytes === null || statSync(path).size === clip.proxy.sizeBytes)
			) {
				doneBytes += statSync(path).size;
				saved.push({ videoId: clip.videoId, path, bytes: statSync(path).size, skipped: true });
				continue;
			}
			const before = doneBytes;
			const result = await downloadResumable({
				url: async () => clip.proxy.url as string,
				path,
				onProgress: (p) => status(`${label}  ${formatBytes(before + p.bytes)} of ${formatBytes(totalBytes)}`),
			});
			doneBytes += result.bytes;
			if (ffmpeg && clip.proxy.source === "rendition" && clip.startTimecode) {
				try {
					await stampTimecode(ffmpeg, path, clip.startTimecode);
				} catch (error) {
					warn(`${clip.proxy.filename}: ${error instanceof Error ? error.message : error}`);
				}
			}
			saved.push({ videoId: clip.videoId, path, bytes: result.bytes, skipped: false });
		}
		endStatus();
	}

	const missing = map.data.filter((c) => c.proxy.status !== "ready");
	ctx.result(
		{
			map: mapPath,
			directory: dir,
			summary: map.summary,
			proxies: saved,
			missing: missing.map((c) => ({
				videoId: c.videoId,
				title: c.title,
				status: c.proxy.status,
				detail: c.proxy.detail,
			})),
		},
		() => {
			out(`map: ${mapPath} (${map.summary.clips} clips)`);
			if (!mapOnly) {
				const fresh = saved.filter((s) => !s.skipped);
				out(
					`proxies: ${fresh.length} downloaded, ${saved.length - fresh.length} already there, into ${dir}` +
						(fresh.length > 0 ? ` (${formatBytes(fresh.reduce((n, s) => n + s.bytes, 0))})` : ""),
				);
			}
			if (missing.length > 0) {
				const preparing = missing.filter((c) => c.proxy.status === "preparing").length;
				out(
					`${missing.length} clips have no proxy yet${preparing > 0 ? ` (${preparing} preparing)` : ""}; ` +
						"kinema conform <folder> --prepare asks Mux for MP4 proxies",
				);
			}
		},
	);
}
