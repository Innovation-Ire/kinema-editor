// Video persistence helpers shared by several routers (videos, versions,
// folders, files, comments): deleting rows and storage, recomputing a stack's
// head, and recording video events. No routes here.
import { and, asc, desc, eq, inArray, type SQL, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { Context } from "hono";
import type { VersionGroup, Video } from "#shared/contract.ts";
import type { Db, VideoFileRow, VideoRow } from "../db/client.ts";
import { projects, videoFiles, videoLinks, videos } from "../db/schema.ts";
import { type EmitEventInput, emitEvent } from "../events/emit.ts";
import type { AppEnv, Principal } from "../http.ts";
import { signalTeam, signalVideo } from "../rooms/signal.ts";
import { afterResponse, chunk } from "./access.ts";
import { type Viewer, videoVisibilityConditions } from "./key-scope.ts";
import { hydrateVideo, type QueryRows, videoHydrationQueries } from "./mappers.ts";

export async function loadVideoFiles(db: Db, videoIds: readonly string[]): Promise<VideoFileRow[]> {
	const files: VideoFileRow[] = [];
	for (const part of chunk(videoIds)) {
		files.push(...(await db.select().from(videoFiles).where(inArray(videoFiles.videoId, part))));
	}
	return files;
}

/** Bytes of the files that are stored (ready, or partly uploaded with a known size). */
export function storedBytes(files: readonly VideoFileRow[]): number {
	return files.reduce((sum, f) => sum + (f.status === "ready" ? (f.sizeBytes ?? 0) : 0), 0);
}

/**
 * One statement that makes the stack's head right: the picked variant of the
 * highest version, else its only or newest variant. The head gets
 * superseded_by_id NULL; every other video in the stack points at it. Put it
 * last in any batch that adds, removes, renumbers or picks videos in a stack.
 * updatedAt is left alone (a head change isn't an edit of the video).
 */
export function stackHeadStatement(db: Db, stackId: string): BatchItem<"sqlite"> {
	// rowid breaks created_at ties (two variants in the same millisecond): the later insert wins.
	const head = sql`(select h.id from videos h where h.version_stack_id = ${stackId}
		order by h.version_number desc, h.picked desc, h.created_at desc, h.rowid desc limit 1)`;
	return db
		.update(videos)
		.set({ supersededById: sql`case when ${videos.id} = ${head} then null else ${head} end` })
		.where(eq(videos.versionStackId, stackId));
}

/** The team a folder belongs to, or null if the folder is gone. */
export async function folderTeamId(db: Db, projectId: string): Promise<string | null> {
	const row = await db
		.select({ teamId: projects.teamId })
		.from(projects)
		.where(eq(projects.id, projectId))
		.get();
	return row?.teamId ?? null;
}

/** Records a video event with the hydrated video; nothing if its folder is gone. */
export async function emitVideoEvent(
	c: Context<AppEnv>,
	row: VideoRow,
	type: EmitEventInput["type"],
	extra: Record<string, unknown> = {},
	/** The folder's team and the hydrated video, when the caller has them (no D1 then). */
	known?: { teamId: string | null; video: Video },
): Promise<void> {
	const db = c.get("db");
	const teamId = known ? known.teamId : await folderTeamId(db, row.projectId);
	if (!teamId) return;
	emitEvent(c, {
		type,
		teamId,
		folderId: row.projectId,
		videoId: row.id,
		data: { video: known?.video ?? (await hydrateVideo(db, row)), ...extra },
	});
}

/** The team of a video's folder, by video id (null when either is gone). */
export async function videoTeamId(db: Db, videoId: string): Promise<string | null> {
	const row = await db
		.select({ teamId: projects.teamId })
		.from(projects)
		.where(eq(projects.id, sql`(select ${videos.projectId} from ${videos} where ${videos.id} = ${videoId})`))
		.get();
	return row?.teamId ?? null;
}

// ---------------------------------------------------------------------------
// Stacks, versions and links (videos, versions and links routers)

/** Every video of a stack: by version number, then oldest variant first. */
export async function loadStack(db: Db, stackId: string): Promise<VideoRow[]> {
	return db
		.select()
		.from(videos)
		.where(eq(videos.versionStackId, stackId))
		.orderBy(asc(videos.versionNumber), asc(videos.createdAt), sql`videos.rowid`);
}

/** Groups a stack's videos (ordered as loadStack orders them) by version number. */
export function toVersionGroups(stack: readonly Video[]): VersionGroup[] {
	const groups: VersionGroup[] = [];
	for (const video of stack) {
		let group = groups.at(-1);
		if (!group || group.versionNumber !== video.versionNumber) {
			group = { versionNumber: video.versionNumber, pickedId: null, variants: [] };
			groups.push(group);
		}
		group.variants.push(video);
		if (video.picked && group.pickedId === null) group.pickedId = video.id;
	}
	return groups;
}

/**
 * The videos linked to `video` that the principal can see: raw clips of a cut
 * by title, or cuts using a raw clip, newest first.
 */
export async function linkedVideoRows(
	db: Db,
	principal: Principal,
	video: Pick<VideoRow, "id" | "kind">,
	limit: number,
	offset = 0,
): Promise<VideoRow[]> {
	const rows = await linkedSide(db, principal, video.id, video.kind === "cut", undefined, limit, offset);
	return rows.map((r) => r.video);
}

/** One direction of linkedVideoRows: a cut's raw clips (isCut) or a clip's cuts. */
function linkedSide(
	db: Db,
	principal: Viewer,
	videoId: string | SQL,
	isCut: boolean,
	gate: SQL | undefined,
	limit: number,
	offset: number,
) {
	return db
		.select({ video: videos })
		.from(videoLinks)
		.innerJoin(videos, eq(videos.id, isCut ? videoLinks.rawId : videoLinks.cutId))
		.where(
			and(
				eq(isCut ? videoLinks.cutId : videoLinks.rawId, videoId),
				gate,
				...videoVisibilityConditions(principal),
			),
		)
		.orderBy(...(isCut ? [asc(videos.title), asc(videos.id)] : [desc(videos.createdAt), desc(videos.id)]))
		.limit(limit)
		.offset(offset);
}

/**
 * linkedVideoRows by video id alone, for a batch that also reads the video:
 * both directions, each gated on the video's kind in SQL (so one of them is
 * empty), and their hydration (videoHydrationQueries) keyed by the same rows.
 * Pass the results to linkedFromRows.
 */
export function linkedVideosQueries(
	db: Db,
	principal: Viewer,
	videoId: string | SQL,
	limit: number,
	offset = 0,
) {
	const isCut = sql`(select v.kind from videos v where v.id = ${videoId}) = 'cut'`;
	const cutSide = linkedSide(db, principal, videoId, true, isCut, limit, offset);
	const rawSide = linkedSide(db, principal, videoId, false, sql`not ${isCut}`, limit, offset);
	const ids = db
		.select({ id: videos.id })
		.from(videos)
		.where(sql`${videos.id} in (select id from (${cutSide}) union select id from (${rawSide}))`);
	return [cutSide, rawSide, ...videoHydrationQueries(db, ids)] as const;
}

/** linkedVideosQueries' rows: the linked rows (in linkedVideoRows' order) and their hydration rows. */
export function linkedFromRows([cutSide, rawSide, files, counts, uploaders]: QueryRows<
	ReturnType<typeof linkedVideosQueries>
>) {
	return { rows: [...cutSide, ...rawSide].map((r) => r.video), files, counts, uploaders };
}

/** A SQLite UNIQUE (or primary key) violation, however the driver wrapped it. */
export function isUniqueViolation(error: unknown): boolean {
	for (let e: unknown = error, depth = 0; e instanceof Error && depth < 5; e = e.cause, depth++) {
		if (/UNIQUE constraint failed/i.test(e.message)) return true;
	}
	return false;
}

/** After the response: wake the video pages and the team's folder views for these videos. */
export function signalVideosChanged(
	c: Context<AppEnv>,
	teamId: string | null,
	changed: readonly { id: string; projectId: string }[],
): void {
	const seen = new Set<string>();
	const work: Promise<void>[] = [];
	for (const { id, projectId } of changed) {
		const key = `${id}:${projectId}`;
		if (seen.has(key)) continue;
		seen.add(key);
		work.push(signalVideo(c.env, id, { type: "video.changed", videoId: id }));
		if (teamId)
			work.push(signalTeam(c.env, teamId, { type: "video.changed", videoId: id, folderId: projectId }));
	}
	if (work.length > 0) afterResponse(c, Promise.all(work));
}
