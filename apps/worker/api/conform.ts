// Offline editing: conform maps (a folder's or a selection's clips with a
// signed proxy URL each and what relinks them to the originals) as JSON, CSV
// or Avid ALE, and Mux MP4 renditions as proxies for clips that have no
// proxy file. Registry: shared/operations/conform.ts. Clip shaping and the
// file formats are in apps/worker/conform/.
//
// D1: one batch loads the team's folders, the videos, their files and their
// rendition rows (one round trip after auth); a page with renditions still
// preparing asks Mux about them (at most every POLL_INTERVAL_MS each) and
// writes the answers in one more batch.

import { and, eq, inArray, isNull, or, type SQL, sql } from "drizzle-orm";
import type { Context } from "hono";
import { Hono } from "hono";
import {
	CONFORM_URL_TTL_SECONDS,
	type ConformClip,
	type ConformFormat,
	type ConformMap,
	conformFolderQuery,
	conformSelectionBody,
	MAX_PREPARE_PROXIES,
	type ProxyResolution,
	prepareProxiesBody,
} from "#shared/operations/conform.ts";
import { currentTeam } from "../bootstrap.ts";
import { buildClip, type ClipRows, type ProxyLocation, type RenditionRow } from "../conform/clip.ts";
import { conformAle, conformCsv } from "../conform/formats.ts";
import { pool } from "../conform/renditions.ts";
import type { Db, ProjectRow, VideoFileRow, VideoRow } from "../db/client.ts";
import { proxyRenditions } from "../db/schema/conform.ts";
import { projects, videoFiles, videos } from "../db/schema.ts";
import { type AppEnv, apiError } from "../http.ts";
import { presignGet } from "../storage/r2.ts";
import { videoProvider } from "../video/select.ts";
import { parseBody, requireWrite, runBatch } from "./access.ts";
import { cursorOffset, encodeCursor, parseQuery } from "./conventions.ts";
import { folderSubtreeSql, visibleFoldersIn } from "./folder-scope.ts";
import { videoVisibilityConditions } from "./key-scope.ts";
import { breadcrumbsFromMap } from "./mappers.ts";

export const conformRoutes = new Hono<AppEnv>();
/** A standalone host supplies authenticated local URLs and never polls cloud renditions. */
const hostDownloads = new WeakMap<
	Env,
	(videoId: string, role: "source" | "proxy") => Promise<string | null>
>();
export function bindConformDownloads(
	env: Env,
	download: (videoId: string, role: "source" | "proxy") => Promise<string | null>,
) {
	hostDownloads.set(env, download);
}

/** A preparing rendition is asked about at most this often. */
export const POLL_INTERVAL_MS = 15_000;
/** Renditions polled per map request (the rest wait for the next read). */
const MAX_POLLS_PER_REQUEST = 25;
const MUX_CONCURRENCY = 6;

// ---------------------------------------------------------------------------
// Loading

type Loaded = {
	byId: Map<string, ProjectRow>;
	videoRows: VideoRow[];
	files: Map<string, { source?: VideoFileRow; proxy?: VideoFileRow }>;
	renditions: Map<string, RenditionRow>;
};

/** `id IN (json_each(ids))`: one bound parameter however long the list. */
const idIn = (column: SQL | typeof videos.id, ids: readonly string[]) =>
	sql`${column} in (select value from json_each(${JSON.stringify(ids)}))`;

/** The folder and (when recursive) everything under it, as a subquery of ids. */
function subtreeSql(folderId: string, recursive: boolean): SQL {
	return recursive ? folderSubtreeSql(folderId) : sql`select ${folderId}`;
}

/** Videos matching `where`, their files and rendition rows, and the team's folders: one round trip. */
async function load(db: Db, teamId: string, where: SQL): Promise<Loaded> {
	const ids = db.select({ id: videos.id }).from(videos).where(where);
	const [folderRows, videoRows, fileRows, renditionRows] = await db.batch([
		db.select().from(projects).where(eq(projects.teamId, teamId)),
		db.select().from(videos).where(where),
		db.select().from(videoFiles).where(inArray(videoFiles.videoId, ids)),
		db.select().from(proxyRenditions).where(inArray(proxyRenditions.videoId, ids)),
	]);
	const files = new Map<string, { source?: VideoFileRow; proxy?: VideoFileRow }>();
	for (const f of fileRows) {
		const entry = files.get(f.videoId) ?? {};
		entry[f.role] = f;
		files.set(f.videoId, entry);
	}
	return {
		byId: new Map(folderRows.map((p) => [p.id, p])),
		videoRows,
		files,
		renditions: new Map(renditionRows.map((r) => [r.videoId, r])),
	};
}

/** "/"-joined folder names below `rootId` (or below what the key may see, for a selection). */
function folderPathOf(
	byId: ReadonlyMap<string, ProjectRow>,
	projectId: string,
	rootId: string | null,
	visible: ReadonlySet<string> | null,
): string {
	const chain = breadcrumbsFromMap(byId, projectId);
	let from = 0;
	if (rootId) from = chain.findIndex((c) => c.id === rootId) + 1;
	else if (visible)
		from = Math.max(
			0,
			chain.findIndex((c) => visible.has(c.id)),
		);
	return chain
		.slice(from)
		.map((c) => c.name)
		.join("/");
}

function clipRows(loaded: Loaded, video: VideoRow, folderPath: string): ClipRows {
	const files = loaded.files.get(video.id);
	return {
		video,
		source: files?.source,
		proxyFile: files?.proxy,
		rendition: loaded.renditions.get(video.id),
		folderPath,
	};
}

// ---------------------------------------------------------------------------
// Renditions still preparing: ask Mux (read-only), remember the answer.

async function refreshPreparing(env: Env, db: Db, rows: ClipRows[], now: number): Promise<void> {
	if (hostDownloads.has(env)) return;
	const due = rows
		.filter(
			(r) =>
				r.proxyFile?.status !== "ready" &&
				r.rendition?.status === "preparing" &&
				r.rendition.muxAssetId === r.video.muxAssetId &&
				(r.rendition.lastPolledAt === null || now - r.rendition.lastPolledAt >= POLL_INTERVAL_MS),
		)
		.slice(0, MAX_POLLS_PER_REQUEST);
	if (due.length === 0) return;
	const updates = await pool(due, MUX_CONCURRENCY, async (r) => {
		const rendition = r.rendition as RenditionRow;
		try {
			const state = await videoProvider(env).readRendition(
				rendition.muxAssetId,
				rendition.resolution as ProxyResolution,
			);
			const next: RenditionRow = { ...rendition, lastPolledAt: now };
			if (state.status === "ready") {
				Object.assign(next, {
					status: "ready",
					renditionName: state.name,
					sizeBytes: state.sizeBytes,
					width: state.width,
					height: state.height,
					error: null,
					updatedAt: now,
				});
			} else if (state.status === "unavailable") {
				Object.assign(next, { status: "unavailable", error: state.error, updatedAt: now });
			} else if (state.status === "absent") {
				// Asked for, but Mux lists nothing: treat as not requested.
				Object.assign(next, {
					status: "unavailable",
					error: "Mux has no record of the rendition; request it again.",
					updatedAt: now,
				});
			}
			r.rendition = next;
			return next;
		} catch (error) {
			console.warn("mux rendition poll failed", rendition.muxAssetId, error);
			r.rendition = { ...rendition, lastPolledAt: now };
			return r.rendition;
		}
	});
	await runBatch(
		db,
		updates.map((u) =>
			db
				.update(proxyRenditions)
				.set({
					status: u.status,
					renditionName: u.renditionName,
					sizeBytes: u.sizeBytes,
					width: u.width,
					height: u.height,
					error: u.error,
					lastPolledAt: u.lastPolledAt,
					updatedAt: u.updatedAt,
				})
				.where(eq(proxyRenditions.videoId, u.videoId)),
		),
	);
}

// ---------------------------------------------------------------------------
// Shaping and signing

async function signLocation(env: Env, location: ProxyLocation, expiresAt: number): Promise<string | null> {
	if (!location) return null;
	if (location.kind === "file") {
		return await presignGet(env, location.key, {
			expiresInSeconds: CONFORM_URL_TTL_SECONDS,
			downloadFilename: location.filename,
		});
	}
	try {
		return await videoProvider(env).renditionUrl(location.playbackId, location.renditionName, expiresAt);
	} catch (error) {
		console.error("rendition url signing failed", error);
		return null;
	}
}

type MapOptions = { format: ConformFormat; originals?: boolean; urls?: boolean };

async function shapeClips(
	env: Env,
	rows: readonly ClipRows[],
	options: MapOptions,
	now: number,
): Promise<ConformClip[]> {
	const expiresAt = now + CONFORM_URL_TTL_SECONDS * 1000;
	// An ALE carries no URLs; skip signing unless asked.
	const signProxies = options.urls ?? options.format !== "ale";
	return await Promise.all(
		rows.map(async (r) => {
			const { clip, location } = buildClip(r);
			const host = hostDownloads.get(env);
			if (host) {
				// Imported cloud metadata cannot make a local file available.
				clip.proxy = {
					...clip.proxy,
					status: "unavailable",
					url: null,
					expiresAt: null,
					detail: "Cloud proxy preparation is unavailable on this host; use host playback.",
				};
				if (options.originals)
					clip.original = { ...clip.original, url: await host(r.video.id, "source"), expiresAt: null };
				return clip;
			}
			if (signProxies && location) {
				const url = await signLocation(env, location, expiresAt);
				if (url) clip.proxy = { ...clip.proxy, url, expiresAt };
			}
			if (options.originals && r.source?.status === "ready" && r.source.key) {
				const url = await presignGet(env, r.source.key, {
					expiresInSeconds: CONFORM_URL_TTL_SECONDS,
					downloadFilename: r.source.filename ?? r.source.key.split("/").pop() ?? "original",
				});
				clip.original = { ...clip.original, url, expiresAt };
			}
			return clip;
		}),
	);
}

function summarize(clips: readonly ConformClip[]): ConformMap["summary"] {
	const count = (status: string) => clips.filter((c) => c.proxy.status === status).length;
	return {
		clips: clips.length,
		proxiesReady: count("ready"),
		proxiesPreparing: count("preparing"),
		proxiesMissing: count("missing"),
		proxiesUnavailable: count("unavailable"),
		proxyBytes: clips.reduce((n, c) => n + (c.proxy.status === "ready" ? (c.proxy.sizeBytes ?? 0) : 0), 0),
		originalBytes: clips.reduce((n, c) => n + (c.original.sizeBytes ?? 0), 0),
	};
}

const fileStem = (name: string) => name.replace(/[^\w.-]+/g, "_").replace(/^_+|_+$/g, "") || "conform";

async function respond(
	c: Context<AppEnv>,
	rows: ClipRows[],
	options: MapOptions & { limit: number; cursor?: string },
	folder: { id: string; name: string } | null,
) {
	const offset = cursorOffset(options.cursor);
	const page = rows.slice(offset, offset + options.limit);
	const nextCursor =
		rows.length > offset + options.limit ? encodeCursor({ o: offset + options.limit }) : null;
	const now = Date.now();
	await refreshPreparing(c.env, c.var.db, page, now);
	const clips = await shapeClips(c.env, page, options, now);
	c.header("Cache-Control", "private, no-store");
	if (options.format === "json") {
		return c.json({
			folder,
			generatedAt: now,
			summary: summarize(clips),
			data: clips,
			nextCursor,
		} satisfies ConformMap);
	}
	const stem = fileStem(folder?.name ?? "selection");
	const headers: Record<string, string> = {
		"Content-Type": options.format === "csv" ? "text/csv; charset=utf-8" : "text/plain; charset=utf-8",
		"Content-Disposition": `attachment; filename="${stem}_conform.${options.format}"`,
	};
	if (nextCursor) headers["Kinema-Next-Cursor"] = nextCursor;
	return c.body(options.format === "csv" ? conformCsv(clips) : conformAle(clips), 200, headers);
}

function kindCondition(kind: "raw" | "cut" | "all"): SQL {
	const cutHeads = and(eq(videos.kind, "cut"), isNull(videos.supersededById)) as SQL;
	if (kind === "raw") return eq(videos.kind, "raw");
	if (kind === "cut") return cutHeads;
	return or(eq(videos.kind, "raw"), cutHeads) as SQL;
}

/** Same order as the docs say: folder path, then title, then id. */
function sortRows(rows: ClipRows[]): ClipRows[] {
	return rows.sort(
		(a, b) =>
			a.folderPath.localeCompare(b.folderPath) ||
			a.video.title.localeCompare(b.video.title, undefined, { numeric: true }) ||
			a.video.id.localeCompare(b.video.id),
	);
}

// ---------------------------------------------------------------------------
// Routes

// GET /folders/:folderId/conform
conformRoutes.get("/folders/:folderId/conform", async (c) => {
	const db = c.var.db;
	const folderId = c.req.param("folderId");
	const query = parseQuery(c, conformFolderQuery);
	const team = await currentTeam(db);
	const where = and(
		sql`${videos.projectId} in (${subtreeSql(folderId, query.recursive ?? true)})`,
		kindCondition(query.kind),
		...videoVisibilityConditions(c.var.principal),
	) as SQL;
	const loaded = await load(db, team.id, where);
	const folder = loaded.byId.get(folderId);
	if (!folder) apiError(404, "not_found", "Folder not found.");
	const rows = sortRows(
		loaded.videoRows.map((v) => clipRows(loaded, v, folderPathOf(loaded.byId, v.projectId, folderId, null))),
	);
	return await respond(c, rows, query, { id: folder.id, name: folder.name });
});

// POST /conform { videoIds, format?, originals?, urls? }
conformRoutes.post("/conform", async (c) => {
	const db = c.var.db;
	const body = await parseBody(c, conformSelectionBody);
	const ids = [...new Set(body.videoIds)];
	const team = await currentTeam(db);
	const loaded = await load(
		db,
		team.id,
		and(
			idIn(videos.id, ids),
			inArray(
				videos.projectId,
				db.select({ id: projects.id }).from(projects).where(eq(projects.teamId, team.id)),
			),
			...videoVisibilityConditions(c.var.principal),
		) as SQL,
	);
	const byVideo = new Map(loaded.videoRows.map((v) => [v.id, v]));
	const missing = ids.filter((id) => !byVideo.has(id));
	if (missing.length > 0) {
		apiError(
			404,
			"not_found",
			`Video not found: ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ", …" : ""}.`,
			{
				details: { missingIds: missing },
			},
		);
	}
	const visible = visibleFoldersIn(loaded.byId, c.var.principal);
	const rows = ids.map((id) => {
		const video = byVideo.get(id) as VideoRow;
		return clipRows(loaded, video, folderPathOf(loaded.byId, video.projectId, null, visible));
	});
	return await respond(c, rows, { ...body, limit: rows.length }, null);
});

// POST /conform/proxies { folderId | videoIds, resolution }
conformRoutes.post("/conform/proxies", async (c) => {
	if (hostDownloads.has(c.env))
		return c.json(
			{
				error: {
					code: "standalone_unsupported",
					message: "Cloud proxy preparation is unavailable; use host playback.",
				},
			},
			501,
		);
	const db = c.var.db;
	const { user, principal } = c.var;
	requireWrite(user);
	const body = await parseBody(c, prepareProxiesBody);
	const team = await currentTeam(db);
	const conditions: SQL[] = [...videoVisibilityConditions(principal)];
	if (body.folderId) {
		conditions.push(sql`${videos.projectId} in (${subtreeSql(body.folderId, true)})`, eq(videos.kind, "raw"));
	} else {
		conditions.push(
			idIn(videos.id, body.videoIds ?? []),
			inArray(
				videos.projectId,
				db.select({ id: projects.id }).from(projects).where(eq(projects.teamId, team.id)),
			),
		);
	}
	const loaded = await load(db, team.id, and(...conditions) as SQL);
	if (body.folderId && !loaded.byId.has(body.folderId)) apiError(404, "not_found", "Folder not found.");
	if (body.videoIds) {
		const found = new Set(loaded.videoRows.map((v) => v.id));
		const missing = body.videoIds.filter((id) => !found.has(id));
		if (missing.length > 0) {
			apiError(404, "not_found", `Video not found: ${missing.slice(0, 5).join(", ")}.`, {
				details: { missingIds: missing },
			});
		}
	}
	const rows = sortRows(
		loaded.videoRows.map((v) =>
			clipRows(loaded, v, folderPathOf(loaded.byId, v.projectId, body.folderId ?? null, null)),
		),
	);
	const resolution = body.resolution;
	// Needs a request: no proxy file, no current rendition (or one that failed at another size).
	const wanted = rows.filter((r) => {
		if (r.proxyFile && (r.proxyFile.status === "ready" || r.proxyFile.status === "uploading")) return false;
		if (r.video.status !== "ready" || !r.video.muxAssetId || !r.video.muxPlaybackId) return false;
		const current = r.rendition?.muxAssetId === r.video.muxAssetId ? r.rendition : undefined;
		return !current || (current.status === "unavailable" && current.resolution !== resolution);
	});
	const batch = wanted.slice(0, MAX_PREPARE_PROXIES);
	const now = Date.now();
	let requested = 0;
	const provider = videoProvider(c.env);
	const written = await pool(batch, MUX_CONCURRENCY, async (r) => {
		const assetId = r.video.muxAssetId as string;
		const base: RenditionRow = {
			videoId: r.video.id,
			muxAssetId: assetId,
			resolution,
			status: "preparing",
			renditionName: `${resolution}.mp4`,
			sizeBytes: null,
			width: null,
			height: null,
			error: null,
			requestedByUserId: user.id,
			requestedByKeyId: principal.key?.id ?? null,
			requestedAt: now,
			lastPolledAt: now,
			updatedAt: now,
		};
		try {
			// Read first: the asset may already have this rendition (no second charge).
			const state = await provider.readRendition(assetId, resolution);
			if (state.status === "absent") {
				await provider.requestRendition(assetId, resolution);
				requested++;
			} else if (state.status === "ready") {
				Object.assign(base, {
					status: "ready",
					renditionName: state.name,
					sizeBytes: state.sizeBytes,
					width: state.width,
					height: state.height,
				});
			} else if (state.status === "unavailable") {
				Object.assign(base, { status: "unavailable", error: state.error });
			} else {
				base.renditionName = state.name;
			}
		} catch (error) {
			console.warn("mux rendition request failed", assetId, error);
			Object.assign(base, {
				status: "unavailable",
				error: error instanceof Error ? error.message : "Mux refused the request.",
			});
		}
		r.rendition = base;
		return base;
	});
	await runBatch(
		db,
		written.map((row) =>
			db
				.insert(proxyRenditions)
				.values(row)
				.onConflictDoUpdate({
					target: proxyRenditions.videoId,
					set: {
						muxAssetId: row.muxAssetId,
						resolution: row.resolution,
						status: row.status,
						renditionName: row.renditionName,
						sizeBytes: row.sizeBytes,
						width: row.width,
						height: row.height,
						error: row.error,
						requestedByUserId: row.requestedByUserId,
						requestedByKeyId: row.requestedByKeyId,
						requestedAt: row.requestedAt,
						lastPolledAt: row.lastPolledAt,
						updatedAt: row.updatedAt,
					},
				}),
		),
	);
	return c.json({
		requested,
		data: rows.map((r) => ({ videoId: r.video.id, proxy: buildClip(r).clip.proxy })),
		remaining: wanted.length - batch.length,
	});
});
