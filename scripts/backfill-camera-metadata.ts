// Backfill camera metadata (source timecode, rate, camera make/model/serial,
// reel/clip name, UMID) for footage uploaded before the CLI sent it, so the
// conform map (GET /api/folders/:id/conform) has Start timecodes and cameras
// to relink by. For each file on the drive it reads the same metadata the CLI
// now sends (apps/cli/lib/camera.ts: the Sony XML sidecar plus ffprobe's tags),
// finds the Kinema video whose original has that file name in that folder,
// and PATCHes /api/videos/:id/files/:role { camera } on the files already
// uploaded (the original, and an uploaded review copy).
//
//   # a manifest from a bulk upload ({server, folders, items}; items with a
//   # videoId and status done, review-uploaded or created)
//   bun scripts/backfill-camera-metadata.ts --manifest manifest.json
//   # or a folder tree on a drive, matched by file name within a Kinema folder and below
//   bun scripts/backfill-camera-metadata.ts --root "/Volumes/Drive/Day 2" --folder fld_123
//   # write (dry run is the default)
//   bun scripts/backfill-camera-metadata.ts --manifest manifest.json --apply \
//     --server https://kinema.example.com --confirm-remote
//
// Auth: KINEMA_API_KEY (needs videos:read and videos:write), or an Access
// JWT (`cloudflared access token -app=https://kinema.example.com`) in
// --token or KINEMA_ACCESS_TOKEN (the env var keeps it out of `ps`); local
// dev needs neither. The server defaults to the manifest's, else local dev.
//
// Read-only on the drive: ffprobe (container headers) and the XML sidecars;
// it never writes, moves or hashes anything there. It doesn't compute
// checksums either: POST /api/videos/:id/files/source/verify has storage hash
// what it holds (see the end of the run's output).
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { describeCamera, type FfprobeTagsJson, readCamera } from "../apps/cli/lib/camera.ts";
import { probeJson } from "../apps/cli/lib/proxy.ts";
import { type CameraMetadata, normalizeCamera } from "../shared/camera.ts";
import type { FileRole, ListResponse, Video, VideoFile } from "../shared/contract.ts";

const { values } = parseArgs({
	options: {
		manifest: { type: "string" },
		root: { type: "string" },
		folder: { type: "string" },
		server: { type: "string" },
		token: { type: "string" },
		apply: { type: "boolean", default: false },
		"confirm-remote": { type: "boolean", default: false },
		report: { type: "string" },
		rate: { type: "string", default: "4" },
		help: { type: "boolean", default: false },
	},
});

function log(line = "") {
	process.stdout.write(`${line}\n`);
}

if (values.help || (!values.manifest && !values.root) || (values.root && !values.folder)) {
	log(
		"usage: bun scripts/backfill-camera-metadata.ts (--manifest <file> | --root <dir> --folder <folderId>)\n" +
			"         [--server <url>] [--token <Access JWT>] [--apply [--confirm-remote]] [--report <out.json>] [--rate <per second>]",
	);
	process.exit(values.help ? 0 : 2);
}

type ManifestItem = { key: string; path: string; folder: string; videoId?: string | null; status: string };
type Manifest = {
	server?: string;
	folders: Record<string, { id: string; name: string }>;
	items: Record<string, ManifestItem> | ManifestItem[];
};

const manifest: Manifest | null = values.manifest
	? (JSON.parse(readFileSync(values.manifest, "utf8")) as Manifest)
	: null;
const server = (values.server ?? manifest?.server ?? "http://localhost:5296").replace(/\/$/, "");
const local = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(server);
if (!local && values.apply && !values["confirm-remote"]) {
	throw new Error(`${server} is not local: pass --confirm-remote to write camera metadata there.`);
}
const apiKey = process.env.KINEMA_API_KEY;
const accessToken = values.token ?? process.env.KINEMA_ACCESS_TOKEN;
const perSecond = Math.max(0.1, Number(values.rate));

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
	for (let attempt = 1; ; attempt++) {
		const res = await fetch(`${server}/api${path}`, {
			method,
			headers: {
				...(body === undefined ? {} : { "content-type": "application/json" }),
				...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
				...(accessToken ? { "cf-access-token": accessToken } : {}),
				...(method !== "GET" ? { "idempotency-key": crypto.randomUUID() } : {}),
				// The local dev bypass only trusts same-origin writes.
				...(local ? { origin: server } : {}),
			},
			body: body === undefined ? undefined : JSON.stringify(body),
			redirect: "manual",
		});
		const text = await res.text();
		if ((res.status === 429 || res.status >= 500) && attempt < 4) {
			await Bun.sleep(Number(res.headers.get("retry-after") ?? attempt * 2) * 1000);
			continue;
		}
		if (res.status >= 300 && res.status < 400) {
			throw new Error(
				`${method} ${path} -> ${res.status} (sign-in redirect? pass --token or KINEMA_API_KEY)`,
			);
		}
		if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 300)}`);
		return JSON.parse(text) as T;
	}
}

// ---------------------------------------------------------------------------
// What's on the drive

type Entry = {
	path: string;
	/** Drive-relative label for the report. */
	label: string;
	/** Kinema folder the file belongs in (manifest), or the subtree to search (--root). */
	folderId: string;
	exactFolder: boolean;
	/** The manifest's record of which video it became. */
	videoId: string | null;
	manifestStatus: string | null;
};

const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".mxf", ".m4v", ".mkv", ".avi", ".mts"]);
const MANIFEST_STATUSES = new Set(["done", "review-uploaded", "created"]);

function walk(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir).sort()) {
		if (name.startsWith(".")) continue; // dotfiles and macOS ._ AppleDouble files
		const path = join(dir, name);
		const st = statSync(path);
		if (st.isDirectory()) walk(path, out);
		else if (VIDEO_EXTENSIONS.has(extname(name).toLowerCase())) out.push(path);
	}
	return out;
}

function driveEntries(): Entry[] {
	if (manifest) {
		const items = Array.isArray(manifest.items) ? manifest.items : Object.values(manifest.items);
		return items
			.filter((i) => MANIFEST_STATUSES.has(i.status) && i.videoId)
			.map((i) => {
				const folder = manifest.folders[i.folder];
				if (!folder) throw new Error(`manifest item ${i.key}: unknown folder ${i.folder}`);
				return {
					path: i.path,
					label: i.key,
					folderId: folder.id,
					exactFolder: true,
					videoId: i.videoId ?? null,
					manifestStatus: i.status,
				};
			});
	}
	const root = resolve(values.root as string);
	return walk(root).map((path) => ({
		path,
		label: relative(root, path),
		folderId: values.folder as string,
		exactFolder: false,
		videoId: null,
		manifestStatus: null,
	}));
}

// ---------------------------------------------------------------------------
// What's in Kinema

async function videosIn(folderId: string, exact: boolean): Promise<Video[]> {
	const all: Video[] = [];
	let cursor: string | null = null;
	do {
		const params = new URLSearchParams({ latestOnly: "false", limit: "100" });
		params.set(exact ? "folder" : "ancestor", folderId);
		if (cursor) params.set("cursor", cursor);
		const page: ListResponse<Video> = await call<ListResponse<Video>>("GET", `/videos?${params}`);
		all.push(...page.data);
		cursor = page.nextCursor;
	} while (cursor);
	return all;
}

const nameKey = (name: string) => name.normalize("NFC").toLowerCase();

// ---------------------------------------------------------------------------

type Outcome =
	| "patch" // camera differs on at least one uploaded file
	| "up_to_date" // every uploaded file already has this camera
	| "no_metadata" // nothing on the drive to send (no sidecar, no tags)
	| "not_uploaded" // the video has no file yet
	| "unmatched" // no video in that folder has this original file name
	| "ambiguous"; // several do

type Row = {
	file: string;
	outcome: Outcome;
	videoId: string | null;
	title: string | null;
	matchedBy: "filename" | "manifest videoId" | null;
	detail: string;
	camera: string | null;
	patches: { role: FileRole; status: VideoFile["status"]; body: { camera: CameraMetadata } }[];
	applied?: { role: FileRole; ok: boolean; error?: string }[];
};

/** Both sides normalised (every key present, null when unknown) and compared field by field. */
function sameCamera(a: VideoFile["camera"], b: CameraMetadata): boolean {
	if (!a) return false;
	const x = normalizeCamera(a);
	const y = normalizeCamera(b);
	return (Object.keys(y) as (keyof CameraMetadata)[]).every((k) => {
		const p = x[k];
		const q = y[k];
		return typeof p === "number" && typeof q === "number" ? Math.abs(p - q) < 1e-9 : p === q;
	});
}

async function main() {
	const entries = driveEntries();
	log(
		`${values.apply ? "Backfilling camera metadata" : "Dry run (pass --apply to write)"} on ${server}: ` +
			`${entries.length} files from ${values.manifest ? `manifest ${values.manifest}` : values.root}`,
	);

	// Index the folders' videos by the original's file name.
	const byFolder = new Map<string, Video[]>();
	for (const e of entries) {
		const key = `${e.exactFolder ? "f" : "a"}:${e.folderId}`;
		if (!byFolder.has(key)) byFolder.set(key, await videosIn(e.folderId, e.exactFolder));
	}
	const total = [...byFolder.values()].reduce((n, v) => n + v.length, 0);
	log(`indexed ${total} videos in ${byFolder.size} folder${byFolder.size === 1 ? "" : "s"}`);

	const rows: Row[] = [];
	for (const e of entries) {
		const videos = byFolder.get(`${e.exactFolder ? "f" : "a"}:${e.folderId}`) ?? [];
		const name = nameKey(basename(e.path));
		const byName = videos.filter((v) => v.source.filename && nameKey(v.source.filename) === name);
		const row: Row = {
			file: e.label,
			outcome: "unmatched",
			videoId: null,
			title: null,
			matchedBy: null,
			detail: "",
			camera: null,
			patches: [],
		};
		rows.push(row);

		let video: Video | undefined;
		if (e.videoId) {
			// Manifest: its videoId, confirmed by the original's name when the original has one.
			video = videos.find((v) => v.id === e.videoId);
			const other = byName.find((v) => v.id !== e.videoId);
			if (!video) {
				row.detail = `manifest video ${e.videoId} is not in folder ${e.folderId} (moved or deleted?)`;
				continue;
			}
			if (video.source.filename && nameKey(video.source.filename) !== name) {
				row.detail = `manifest video ${video.id} holds ${video.source.filename}, not ${basename(e.path)}`;
				continue;
			}
			if (other) {
				row.outcome = "ambiguous";
				row.detail = `${other.id} in the same folder also holds ${basename(e.path)}`;
				continue;
			}
			row.matchedBy = video.source.filename ? "filename" : "manifest videoId";
		} else {
			if (byName.length > 1) {
				row.outcome = "ambiguous";
				row.detail = `${byName.length} videos hold ${basename(e.path)}: ${byName.map((v) => v.id).join(", ")}`;
				continue;
			}
			video = byName[0];
			if (!video) {
				row.detail = `no video under ${e.folderId} has an original named ${basename(e.path)}`;
				continue;
			}
			row.matchedBy = "filename";
		}
		row.videoId = video.id;
		row.title = video.title;

		const json = (await probeJson(e.path).catch(() => null)) as FfprobeTagsJson | null;
		const read = readCamera(e.path, json);
		row.camera = describeCamera(read);
		if (read.notes.length) row.detail = read.notes.join("; ");
		if (!read.camera) {
			row.outcome = "no_metadata";
			continue;
		}
		const camera = read.camera;
		const files = (["source", "proxy"] as const)
			.map((role) => ({ role, file: video[role] }))
			// PATCH needs the file's row: uploaded, or uploading. A review copy
			// made by Mux (no proxy file) has none and needs none.
			.filter(({ file }) => file.status === "ready" || file.status === "uploading");
		if (files.length === 0) {
			row.outcome = "not_uploaded";
			continue;
		}
		row.patches = files
			.filter(({ file }) => !sameCamera(file.camera ?? null, camera))
			.map(({ role, file }) => ({ role, status: file.status, body: { camera } }));
		row.outcome = row.patches.length ? "patch" : "up_to_date";
		if (row.patches.some((p) => p.status === "uploading")) {
			row.detail = [
				row.detail,
				"original still uploading: a restarted upload clears camera; re-run after the upload finishes",
			]
				.filter(Boolean)
				.join("; ");
		}
	}

	if (values.apply) {
		for (const row of rows.filter((r) => r.outcome === "patch")) {
			row.applied = [];
			for (const p of row.patches) {
				try {
					await call("PATCH", `/videos/${encodeURIComponent(row.videoId as string)}/files/${p.role}`, p.body);
					row.applied.push({ role: p.role, ok: true });
				} catch (error) {
					row.applied.push({ role: p.role, ok: false, error: String(error) });
				}
				await Bun.sleep(1000 / perSecond);
			}
		}
	}

	// Report
	const count = (o: Outcome) => rows.filter((r) => r.outcome === o).length;
	for (const row of rows) {
		const roles = row.patches
			.map((p) => `${p.role}${p.status === "uploading" ? " (uploading)" : ""}`)
			.join("+");
		const applied = row.applied ? ` ${row.applied.every((a) => a.ok) ? "applied" : "FAILED"}` : "";
		log(
			`${row.outcome.padEnd(12)} ${row.file}` +
				`${row.videoId ? `  -> ${row.videoId}` : ""}${roles ? `  [${roles}]${applied}` : ""}` +
				`${row.camera ? `  ${row.camera}` : ""}${row.detail ? `  (${row.detail})` : ""}`,
		);
		for (const a of row.applied ?? []) if (!a.ok) log(`             ${a.role}: ${a.error}`);
	}
	const patches = rows.flatMap((r) => r.patches);
	log();
	log(
		`${rows.length} files: ${count("patch")} to ${values.apply ? "patch (done)" : "patch"} ` +
			`(${patches.length} PATCH requests: ${patches.filter((p) => p.role === "source").length} originals, ` +
			`${patches.filter((p) => p.role === "proxy").length} review copies), ${count("up_to_date")} up to date, ` +
			`${count("no_metadata")} without metadata, ${count("not_uploaded")} not uploaded yet, ` +
			`${count("unmatched")} unmatched, ${count("ambiguous")} ambiguous.`,
	);
	if (values.apply) {
		const failed = rows.flatMap((r) => r.applied ?? []).filter((a) => !a.ok).length;
		log(failed ? `${failed} PATCH requests failed (listed above).` : "Every PATCH succeeded.");
	}
	log(
		"Checksums: nothing here hashes the originals. POST /api/videos/<id>/files/source/verify (kinema verify <id>, " +
			"storage:manage) has storage stream the stored object through SHA-256 and record it as the file's sha256 " +
			"(verification: recorded), which fills the conform map's SHA256 column; about 7 minutes per 100 GB.",
	);
	if (values.report) {
		writeFileSync(
			values.report,
			`${JSON.stringify({ server, applied: values.apply, generatedAt: new Date().toISOString(), rows }, null, "\t")}\n`,
		);
		log(`report: ${values.report}`);
	}
}

await main();
