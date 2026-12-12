// Visual, spoken and shot search for GET /search (types frames, speech,
// shots). Returns candidate time ranges per clip, best first; the search
// route then re-checks every clip against the caller's visibility in D1 (the
// same conditions as every other search type) before anything is returned.
//
// Vectorize narrows first: the team's namespace, the vector kind, and the
// caller's folders when the list is short enough for a filter (Vectorize
// filters are capped at 2 KB). Hits below a floor, or too far below the best
// hit, are dropped: embeddinggemma-2 scores sit in a narrow band (smoke check
// 2026-12-10: "carousel" vs a matching frame 0.648-0.683, vs a test pattern
// 0.602; a matching transcript chunk 0.71-0.76, an unrelated one 0.59-0.65),
// so the window around the best hit does most of the work.
import { and, eq, inArray, or, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { chunk } from "../../api/access.ts";
import type { Db } from "../../db/client.ts";
import {
	mediaIndexRuns,
	shotTags,
	transcriptChunks,
	videoFrames,
	videoShots,
} from "../../db/schema/media-index.ts";
import type { MediaIndexDeps, VectorKind, VectorMatch } from "./deps.ts";

export type MediaSearchType = "frames" | "speech" | "shots";
export type HitSource = "visual" | "speech" | "tag" | "person";

export type MediaRange = {
	videoId: string;
	start: number;
	end: number;
	score: number;
	source: HitSource;
	/** An indexed frame time to show (signed for the same time and width as when indexed). */
	thumbnailT: number | null;
	snippet: string | null;
	shotId: string | null;
};

/** Vectorize topK without metadata or values. */
const TOP_K = 100;
/** Folder ids in a Vectorize filter; past this, D1 alone filters (2 KB filter cap). */
export const MAX_FILTER_FOLDERS = 40;
// frames 0.62: matching frames scored 0.648+, a test pattern 0.602 and a nonsense
// query ("zzqxv") ~0.60 against the same fixture. A stopgap until the search-
// quality eval (bench) calibrates this on real footage.
const FLOOR: Record<"frames" | "speech", number> = { frames: 0.62, speech: 0.62 };
const WINDOW: Record<"frames" | "speech", number> = { frames: 0.08, speech: 0.1 };
/** Half-width of the range a single frame stands for, seconds. */
const FRAME_REACH = 10;
/** Hits of one clip closer than this merge into one range. */
const MERGE_GAP = 2;
const MAX_TAG_ROWS = 500;

export type MediaSearchInput = {
	teamId: string;
	q: string;
	type: MediaSearchType;
	/** Folders to pre-filter on in Vectorize (null: no folder filter). D1 re-checks regardless. */
	folderIds: readonly string[] | null;
	/** Only clips of these kinds (empty: any). Applied in D1, so it narrows what Vectorize returned. */
	kinds?: readonly string[];
};

/** `column` (a video id) names a video of one of `kinds`; undefined when there is no kind filter. */
function kindCondition(column: SQLWrapper, kinds: readonly string[] | undefined): SQL | undefined {
	if (!kinds || kinds.length === 0) return undefined;
	return sql`${column} in (select id from videos where kind in (select value from json_each(${JSON.stringify(kinds)})))`;
}

/** Ranges of one clip merged where they overlap or nearly touch; the best hit leads. */
export function mergeRanges(ranges: readonly MediaRange[]): MediaRange[] {
	const byVideo = new Map<string, MediaRange[]>();
	for (const r of ranges) byVideo.set(r.videoId, [...(byVideo.get(r.videoId) ?? []), r]);
	const out: MediaRange[] = [];
	for (const list of byVideo.values()) {
		list.sort((a, b) => a.start - b.start);
		let current: MediaRange | null = null;
		for (const r of list) {
			if (current && r.start <= current.end + MERGE_GAP) {
				const best: MediaRange = r.score > current.score ? r : current;
				const snippets: string[] = [current.snippet, r.snippet].filter((s): s is string => !!s);
				current = {
					...best,
					start: Math.min(current.start, r.start),
					end: Math.max(current.end, r.end),
					snippet: best.source === "speech" ? best.snippet : [...new Set(snippets)].join(", ") || null,
				};
			} else {
				if (current) out.push(current);
				current = { ...r };
			}
		}
		if (current) out.push(current);
	}
	return out.sort((a, b) => b.score - a.score || a.videoId.localeCompare(b.videoId) || a.start - b.start);
}

/** Matches at or above the floor and within the window of the best one. */
export function keepRelevant(matches: readonly VectorMatch[], type: "frames" | "speech"): VectorMatch[] {
	const best = matches.reduce((m, x) => Math.max(m, x.score), Number.NEGATIVE_INFINITY);
	const min = Math.max(FLOOR[type], best - WINDOW[type]);
	return matches.filter((m) => m.score >= min);
}

const round = (n: number) => Math.round(n * 1000) / 1000;

async function vectorMatches(
	deps: MediaIndexDeps,
	input: MediaSearchInput,
	kinds: VectorKind[],
): Promise<VectorMatch[]> {
	const [vector] = await deps.embedQueries([input.q]);
	if (!vector) return [];
	const filter: Record<string, { $in: string[] } | { $eq: string }> = {
		kind: kinds.length === 1 ? { $eq: kinds[0] as string } : { $in: kinds },
	};
	if (input.folderIds && input.folderIds.length <= MAX_FILTER_FOLDERS) {
		if (input.folderIds.length === 0) return [];
		filter.folderId = { $in: [...input.folderIds] };
	}
	return await deps.query(vector, { namespace: input.teamId, topK: TOP_K, filter });
}

/** For speech hits: the indexed frame of each video nearest each time. */
async function nearestFrames(
	db: Db,
	wanted: { videoId: string; t: number }[],
): Promise<Map<string, number | null>> {
	const out = new Map<string, number | null>();
	const ids = [...new Set(wanted.map((w) => w.videoId))];
	const frames: { videoId: string; seconds: number }[] = [];
	for (const part of chunk(ids)) {
		frames.push(
			...(await db
				.select({ videoId: videoFrames.videoId, seconds: videoFrames.seconds })
				.from(videoFrames)
				.innerJoin(
					mediaIndexRuns,
					and(
						eq(mediaIndexRuns.videoId, videoFrames.videoId),
						eq(mediaIndexRuns.generation, videoFrames.generation),
					),
				)
				.where(inArray(videoFrames.videoId, part))
				.all()),
		);
	}
	for (const w of wanted) {
		let best: number | null = null;
		for (const f of frames) {
			if (f.videoId === w.videoId && (best === null || Math.abs(f.seconds - w.t) < Math.abs(best - w.t)))
				best = f.seconds;
		}
		out.set(`${w.videoId}@${w.t}`, best);
	}
	return out;
}

async function frameRanges(db: Db, deps: MediaIndexDeps, input: MediaSearchInput): Promise<MediaRange[]> {
	const matches = keepRelevant(await vectorMatches(deps, input, ["frame", "shot"]), "frames");
	if (matches.length === 0) return [];
	const score = new Map(matches.map((m) => [m.id, m.score]));
	const ids = matches.map((m) => m.id);
	const ranges: MediaRange[] = [];
	for (const part of chunk(ids)) {
		const frames = await db
			.select({
				vectorId: videoFrames.vectorId,
				videoId: videoFrames.videoId,
				seconds: videoFrames.seconds,
				tags: videoFrames.tags,
				shotStart: videoShots.startSeconds,
				shotEnd: videoShots.endSeconds,
				shotId: videoShots.id,
			})
			.from(videoFrames)
			.leftJoin(videoShots, eq(videoShots.id, videoFrames.shotId))
			.where(and(inArray(videoFrames.vectorId, part), kindCondition(videoFrames.videoId, input.kinds)))
			.all();
		for (const f of frames) {
			ranges.push({
				videoId: f.videoId,
				start: round(Math.max(f.shotStart ?? 0, f.seconds - FRAME_REACH, 0)),
				end: round(Math.min(f.shotEnd ?? Number.POSITIVE_INFINITY, f.seconds + FRAME_REACH)),
				score: round(score.get(f.vectorId) ?? 0),
				source: "visual",
				thumbnailT: f.seconds,
				snippet: f.tags.length > 0 ? f.tags.join(", ") : null,
				shotId: f.shotId ?? null,
			});
		}
		const shots = await db
			.select()
			.from(videoShots)
			.where(and(inArray(videoShots.vectorId, part), kindCondition(videoShots.videoId, input.kinds)))
			.all();
		for (const s of shots) {
			ranges.push({
				videoId: s.videoId,
				start: round(s.startSeconds),
				end: round(s.endSeconds),
				score: round(score.get(s.vectorId ?? "") ?? 0),
				source: "visual",
				thumbnailT: s.frameSeconds,
				snippet: null,
				shotId: s.id,
			});
		}
	}
	return mergeRanges(ranges);
}

async function speechRanges(db: Db, deps: MediaIndexDeps, input: MediaSearchInput): Promise<MediaRange[]> {
	const matches = keepRelevant(await vectorMatches(deps, input, ["speech"]), "speech");
	if (matches.length === 0) return [];
	const score = new Map(matches.map((m) => [m.id, m.score]));
	const rows: { vectorId: string; videoId: string; start: number; end: number; text: string }[] = [];
	for (const part of chunk(matches.map((m) => m.id))) {
		rows.push(
			...(await db
				.select({
					vectorId: transcriptChunks.vectorId,
					videoId: transcriptChunks.videoId,
					start: transcriptChunks.startSeconds,
					end: transcriptChunks.endSeconds,
					text: transcriptChunks.text,
				})
				.from(transcriptChunks)
				.where(
					and(inArray(transcriptChunks.vectorId, part), kindCondition(transcriptChunks.videoId, input.kinds)),
				)
				.all()),
		);
	}
	const thumbs = await nearestFrames(
		db,
		rows.map((r) => ({ videoId: r.videoId, t: r.start })),
	);
	return mergeRanges(
		rows.map((r) => ({
			videoId: r.videoId,
			start: round(r.start),
			end: round(r.end),
			score: round(score.get(r.vectorId) ?? 0),
			source: "speech",
			thumbnailT: thumbs.get(`${r.videoId}@${r.start}`) ?? null,
			snippet: r.text.length > 240 ? `${r.text.slice(0, 240)}…` : r.text,
			shotId: null,
		})),
	);
}

/**
 * Shots whose tags or people match `q`: a tag inside the query ("Ryan
 * laughing" finds Ryan) or the query inside a tag ("carousel" finds the auto
 * tag "a carousel"). People rank first, then manual tags, then auto tags.
 */
async function shotRanges(db: Db, input: MediaSearchInput): Promise<MediaRange[]> {
	const q = input.q.trim().toLowerCase();
	if (!q) return [];
	const rows = await db
		.select({
			shotId: shotTags.shotId,
			kind: shotTags.kind,
			tag: shotTags.tag,
			score: shotTags.score,
			videoId: videoShots.videoId,
			start: videoShots.startSeconds,
			end: videoShots.endSeconds,
			frame: videoShots.frameSeconds,
		})
		.from(shotTags)
		.innerJoin(videoShots, eq(videoShots.id, shotTags.shotId))
		.where(
			and(
				or(
					sql`length(${shotTags.tagKey}) >= 2 and instr(${q}, ${shotTags.tagKey}) > 0`,
					sql`instr(${shotTags.tagKey}, ${q}) > 0`,
				),
				input.folderIds && input.folderIds.length <= MAX_FILTER_FOLDERS
					? sql`${videoShots.videoId} in (select id from videos where project_id in (select value from json_each(${JSON.stringify(input.folderIds)})))`
					: undefined,
				kindCondition(videoShots.videoId, input.kinds),
			),
		)
		.limit(MAX_TAG_ROWS)
		.all();
	const weight = { person: 1, tag: 0.95, auto: 0 } as const;
	const byShot = new Map<string, MediaRange>();
	for (const r of rows) {
		const score = r.kind === "auto" ? Math.min(0.9, 0.5 + (r.score ?? 0) / 10) : weight[r.kind];
		const source: HitSource = r.kind === "person" ? "person" : "tag";
		const existing = byShot.get(r.shotId);
		const snippet = existing?.snippet ? `${existing.snippet}, ${r.tag}` : r.tag;
		if (!existing || score > existing.score) {
			byShot.set(r.shotId, {
				videoId: r.videoId,
				start: round(r.start),
				end: round(r.end),
				score: round(score),
				source,
				thumbnailT: r.frame,
				snippet,
				shotId: r.shotId,
			});
		} else {
			existing.snippet = snippet;
		}
	}
	return [...byShot.values()].sort(
		(a, b) => b.score - a.score || a.videoId.localeCompare(b.videoId) || a.start - b.start,
	);
}

/** Candidate ranges, best first. Not yet visibility-checked: the caller re-checks every videoId in D1. */
export async function mediaSearch(
	db: Db,
	deps: MediaIndexDeps,
	input: MediaSearchInput,
): Promise<MediaRange[]> {
	switch (input.type) {
		case "frames":
			return await frameRanges(db, deps, input);
		case "speech":
			return await speechRanges(db, deps, input);
		case "shots":
			return await shotRanges(db, input);
	}
}
