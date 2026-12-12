// GET /api/search: one query over folder names, video titles, comment text
// and transcript text. Results come grouped by type in a fixed order
// (folders, videos, comments, transcripts); the cursor carries the type and
// the offset within it. Every type applies the key's folder and kind rules,
// and paths are trimmed to the key's folders.
//
// The media index types (frames, speech, shots; apps/worker/media/index/search.ts)
// are searched only when `types` names them. Their candidates come from
// Vectorize (or shot tags) and are re-checked here against the same video
// conditions as every other type, so a hidden clip never comes back.
//
// SQLite's LIKE is case-insensitive for ASCII, which is enough at this scale.
import { and, asc, desc, eq, inArray, isNull, or, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { Hono } from "hono";
import type { Scope } from "#shared/api.ts";
import {
	MEDIA_SEARCH_TYPES,
	SEARCH_TYPES,
	type SearchHit,
	type SearchType,
	VIDEO_KINDS,
} from "#shared/contract.ts";
import { splitList } from "#shared/query.ts";
import { currentTeam } from "../bootstrap.ts";
import type { CommentRow, ProjectRow, VideoRow } from "../db/client.ts";
import { comments, projects, transcriptSegments, videos } from "../db/schema.ts";
import { aliased, Wave } from "../db/wave.ts";
import { type AppEnv, apiError } from "../http.ts";
import { depsFromEnv } from "../media/index/deps.ts";
import { FRAME_WIDTH } from "../media/index/sampling.ts";
import { type MediaRange, mediaSearch } from "../media/index/search.ts";
import { videoProvider } from "../video/select.ts";
import { chunk } from "./access.ts";
import { decodeCursor, encodeCursor, operationQuery, parseQuery } from "./conventions.ts";
import { folderSubtreeSql, likePattern } from "./folder-scope.ts";
import { toSummary } from "./folders.ts";
import {
	folderVisibilityCondition,
	trimPath,
	videoVisibilityConditions,
	visibleProjectIds,
} from "./key-scope.ts";
import {
	breadcrumbsFromMap,
	type CommentHydrationRows,
	commentHydrationQueries,
	hydrateLoadedComments,
	toFolder,
} from "./mappers.ts";

export const searchRoutes = new Hono<AppEnv>();

/** The scope each result type needs beyond folders:read (the operation's own scope). */
const TYPE_SCOPES: Record<SearchType, Scope | null> = {
	folders: null,
	videos: "videos:read",
	comments: "comments:read",
	transcripts: "media:read",
	frames: "media:read",
	speech: "media:read",
	shots: "media:read",
};

const OPT_IN: ReadonlySet<SearchType> = new Set(MEDIA_SEARCH_TYPES);
const HIT_TYPE = { frames: "frame", speech: "speech", shots: "shot" } as const;

/** Signed stills for hits, at the indexed frame times (so Mux makes no new thumbnails). */
async function hitThumbnails(env: Env, hits: readonly { video: VideoRow; t: number | null }[]) {
	const out = new Map<string, string>();
	const byPlayback = new Map<string, Set<number>>();
	for (const { video, t } of hits) {
		if (t === null || !video.muxPlaybackId || video.status !== "ready") continue;
		byPlayback.set(video.muxPlaybackId, (byPlayback.get(video.muxPlaybackId) ?? new Set()).add(t));
	}
	await Promise.all(
		[...byPlayback].map(async ([playbackId, times]) => {
			try {
				const signed = await videoProvider(env).signFrameUrls(
					playbackId,
					[...times].map((timeSeconds) => ({ timeSeconds, width: FRAME_WIDTH })),
				);
				for (const frame of signed) out.set(`${playbackId}@${frame.timeSeconds}`, frame.url);
			} catch (error) {
				console.error("search thumbnail signing failed", error);
			}
		}),
	);
	return out;
}

const SNIPPET_CONTEXT = 60;

/** The text around the first match, ±60 characters, with ellipses where cut. */
function snippetOf(text: string, q: string): string {
	const at = text.toLowerCase().indexOf(q.toLowerCase());
	if (at < 0) return text.length > SNIPPET_CONTEXT * 2 ? `${text.slice(0, SNIPPET_CONTEXT * 2)}…` : text;
	const start = Math.max(0, at - SNIPPET_CONTEXT);
	const end = Math.min(text.length, at + q.length + SNIPPET_CONTEXT);
	return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

const matches = (text: string | null, q: string) => !!text && text.toLowerCase().includes(q.toLowerCase());

function listParam<T extends string>(value: string | undefined, allowed: readonly T[], name: string): T[] {
	const values = splitList(value);
	const unknown = values.find((v) => !(allowed as readonly string[]).includes(v));
	if (unknown) apiError(400, "invalid_query", `${name}: "${unknown}" isn't one of ${allowed.join(", ")}.`);
	return values as T[];
}

type SearchQuery = {
	q: string;
	types?: string;
	folder?: string;
	ancestor?: string;
	kind?: string;
	latestOnly?: boolean;
	view?: "full" | "compact";
	limit: number;
	cursor?: string;
};

searchRoutes.get("/search", async (c) => {
	const db = c.get("db");
	const principal = c.get("principal");
	const query = parseQuery(c, operationQuery("search.query")) as SearchQuery;
	const q = query.q;

	const canSearch = (type: SearchType) => {
		const scope = TYPE_SCOPES[type];
		return scope === null || principal.effectiveScopes.has(scope);
	};
	const requested = listParam(query.types, SEARCH_TYPES, "types");
	const denied = requested.filter((t) => !canSearch(t));
	if (denied.length > 0) {
		const missing = [...new Set(denied.map((t) => TYPE_SCOPES[t]))];
		apiError(
			403,
			"insufficient_scope",
			`Searching ${denied.join(" and ")} needs the ${missing.join(", ")} scope.`,
			{
				details: { missingScopes: missing },
			},
		);
	}
	const types = SEARCH_TYPES.filter((t) =>
		requested.length > 0 ? requested.includes(t) : canSearch(t) && !OPT_IN.has(t),
	);
	const kinds = listParam(query.kind, VIDEO_KINDS, "kind");
	const latestOnly = query.latestOnly ?? true;
	const limit = query.limit;

	const cursor = decodeCursor(query.cursor);
	let startIndex = 0;
	let startOffset = 0;
	if (cursor) {
		const index = types.indexOf(cursor.t as SearchType);
		const o = cursor.o;
		if (index < 0 || typeof o !== "number" || !Number.isSafeInteger(o) || o < 0) {
			apiError(400, "invalid_cursor", "The cursor is not one this API returned for this search.");
		}
		startIndex = index;
		startOffset = o;
	}

	const [team, visible] = await Promise.all([currentTeam(db), visibleProjectIds(db, principal)]);
	// A folder filter outside the key's folders matches nothing.
	for (const id of [query.folder, query.ancestor]) {
		if (id && visible && !visible.has(id)) return c.json({ data: [], nextCursor: null });
	}
	// One batch holds the folder map (for hit paths), every SQL type's hit
	// query and (full view) the comment hits' hydration. Each SQL fetcher adds
	// its query when called and reads its rows once the batch is back; the
	// media types (Vectorize) run alongside it.
	const wave = new Wave(db);
	const teamFolders = wave.add(db.select().from(projects).where(eq(projects.teamId, team.id)));
	let startWave = () => {};
	const waveDone = new Promise<void>((resolve) => {
		startWave = resolve;
	}).then(() => wave.run());
	let byId = new Map<string, ProjectRow>();
	const folderMap = waveDone.then(() => {
		byId = new Map(teamFolders().map((row) => [row.id, row]));
	});
	const pathOf = (folderId: string) => trimPath(breadcrumbsFromMap(byId, folderId), visible);
	const pattern = likePattern(q);
	const like = (column: SQLWrapper) => sql`${column} like ${pattern} escape '\\'`;

	/** `folder` and `ancestor` on a video's folder. */
	const placed: SQL[] = [];
	if (query.folder) placed.push(eq(videos.projectId, query.folder));
	if (query.ancestor) placed.push(sql`${videos.projectId} in (${folderSubtreeSql(query.ancestor)})`);
	/** Conditions on `videos` shared by video, comment and transcript hits. */
	const videoConditions = (heads: boolean): (SQL | undefined)[] => [
		eq(projects.teamId, team.id),
		...videoVisibilityConditions(principal),
		kinds.length > 0 ? inArray(videos.kind, kinds) : undefined,
		heads ? isNull(videos.supersededById) : undefined,
		...placed,
	];
	const unresolved = sql<number>`(select count(*) from comments uc
		where uc.video_id = "videos"."id" and uc.resolved = 0 and uc.parent_id is null)`;

	/** Folders for the Vectorize pre-filter: the folder filter, else the key's folders; null = no filter. */
	const mediaFolders = async (): Promise<string[] | null> => {
		if (query.folder) return [query.folder];
		if (query.ancestor) {
			const rows = await db.all<{ id: string }>(folderSubtreeSql(query.ancestor));
			return rows.map((r) => r.id).filter((id) => !visible || visible.has(id));
		}
		return visible ? [...visible] : null;
	};
	type MediaHit = { range: MediaRange; video: VideoRow; unresolved: number };
	const mediaCache = new Map<SearchType, Promise<MediaHit[]>>();
	/** Every visible hit of a media type, best first (computed once per request). */
	const mediaHits = (type: (typeof MEDIA_SEARCH_TYPES)[number]): Promise<MediaHit[]> => {
		let hits = mediaCache.get(type);
		if (!hits) {
			hits = (async () => {
				let ranges: MediaRange[];
				try {
					ranges = await mediaSearch(db, depsFromEnv(c.env), {
						teamId: team.id,
						q,
						type,
						folderIds: await mediaFolders(),
						kinds,
					});
				} catch (error) {
					console.error("media search failed", type, error);
					apiError(500, "internal", "Visual and spoken search is unavailable right now. Try again.");
				}
				const ids = [...new Set(ranges.map((r) => r.videoId))];
				const visibleVideos = new Map<string, { video: VideoRow; unresolved: number }>();
				for (const part of chunk(ids)) {
					const rows = await db
						.select({ video: videos, unresolved })
						.from(videos)
						.innerJoin(projects, eq(projects.id, videos.projectId))
						.where(and(inArray(videos.id, part), ...videoConditions(latestOnly)))
						.all();
					for (const row of rows) visibleVideos.set(row.video.id, row);
				}
				return ranges.flatMap((range) => {
					const row = visibleVideos.get(range.videoId);
					return row ? [{ range, ...row }] : [];
				});
			})();
			mediaCache.set(type, hits);
		}
		return hits;
	};
	const mediaFetcher =
		(type: (typeof MEDIA_SEARCH_TYPES)[number]) =>
		async (offset: number, count: number): Promise<SearchHit[]> => {
			const page = (await mediaHits(type)).slice(offset, offset + count);
			const thumbs = await hitThumbnails(
				c.env,
				page.map((h) => ({ video: h.video, t: h.range.thumbnailT })),
			);
			await folderMap;
			return page.map(({ range, video, unresolved }) => ({
				type: HIT_TYPE[type],
				id: video.id,
				videoId: video.id,
				title: video.title,
				snippet: range.snippet,
				t: range.start,
				end: range.end,
				score: range.score,
				source: range.source,
				thumbnailUrl:
					range.thumbnailT === null
						? null
						: (thumbs.get(`${video.muxPlaybackId}@${range.thumbnailT}`) ?? null),
				...(type === "speech" ? {} : { shotId: range.shotId }),
				path: pathOf(video.projectId),
				video: toSummary(video, unresolved),
			}));
		};

	const commentRows = new Map<string, { row: CommentRow; video: VideoRow }>();
	const commentHydration: { rows: (() => CommentHydrationRows) | null } = { rows: null };
	const fetchers: Record<SearchType, (offset: number, count: number) => Promise<SearchHit[]>> = {
		folders: async (offset, count) => {
			const folderPlace: SQL[] = [];
			if (query.folder) folderPlace.push(eq(projects.parentId, query.folder));
			if (query.ancestor) folderPlace.push(sql`${projects.id} in (${folderSubtreeSql(query.ancestor)})`);
			const found = wave.add(
				db
					.select()
					.from(projects)
					.where(
						and(
							eq(projects.teamId, team.id),
							folderVisibilityCondition(principal) ?? undefined,
							or(like(projects.name), like(sql`coalesce(${projects.description}, '')`)),
							...folderPlace,
						),
					)
					.orderBy(asc(projects.name), asc(projects.id))
					.limit(count)
					.offset(offset),
			);
			await folderMap;
			return found().map((row) => ({
				type: "folder",
				id: row.id,
				title: row.name,
				snippet: matches(row.name, q) || !row.description ? null : snippetOf(row.description, q),
				t: null,
				path: pathOf(row.id),
				folder: toFolder(row, visible),
			}));
		},
		videos: async (offset, count) => {
			const found = wave.add(
				db
					.select({ video: aliased(videos, "v_"), unresolved: unresolved.as("unresolved") })
					.from(videos)
					.innerJoin(projects, eq(projects.id, videos.projectId))
					.where(
						and(
							or(like(videos.title), like(sql`coalesce(${videos.description}, '')`)),
							...videoConditions(latestOnly),
						),
					)
					.orderBy(desc(videos.updatedAt), desc(videos.id))
					.limit(count)
					.offset(offset),
			);
			await folderMap;
			return found().map(({ video, unresolved }) => ({
				type: "video",
				id: video.id,
				title: video.title,
				snippet: matches(video.title, q) || !video.description ? null : snippetOf(video.description, q),
				t: null,
				path: pathOf(video.projectId),
				video: toSummary(video, unresolved),
			}));
		},
		comments: async (offset, count) => {
			const where = and(like(comments.text), ...videoConditions(false));
			const order = [desc(comments.createdAt), desc(comments.id)];
			const found = wave.add(
				db
					.select({
						comment: aliased(comments, "c_"),
						video: aliased(videos, "v_"),
						unresolved: unresolved.as("unresolved"),
					})
					.from(comments)
					.innerJoin(videos, eq(videos.id, comments.videoId))
					.innerJoin(projects, eq(projects.id, videos.projectId))
					.where(where)
					.orderBy(...order)
					.limit(count)
					.offset(offset),
			);
			// The full view's comment objects: hydrated in the same batch, keyed
			// by the same hits; only the ones on the page are used.
			if (query.view !== "compact") {
				const hitIds = db
					.select({ id: comments.id })
					.from(comments)
					.innerJoin(videos, eq(videos.id, comments.videoId))
					.innerJoin(projects, eq(projects.id, videos.projectId))
					.where(where)
					.orderBy(...order)
					.limit(count)
					.offset(offset);
				commentHydration.rows = wave.addAll(commentHydrationQueries(db, sql`select id from (${hitIds})`));
			}
			await folderMap;
			return found().map(({ comment: row, video, unresolved }) => {
				commentRows.set(row.id, { row, video });
				return {
					type: "comment" as const,
					id: row.id,
					title: video.title,
					snippet: snippetOf(row.text, q),
					t: row.timestampSeconds,
					path: pathOf(video.projectId),
					video: toSummary(video, unresolved),
				};
			});
		},
		transcripts: async (offset, count) => {
			const found = wave.add(
				db
					.select({
						text: transcriptSegments.text,
						start: transcriptSegments.startSeconds,
						video: aliased(videos, "v_"),
						unresolved: unresolved.as("unresolved"),
					})
					.from(transcriptSegments)
					.innerJoin(videos, eq(videos.id, transcriptSegments.videoId))
					.innerJoin(projects, eq(projects.id, videos.projectId))
					.where(and(like(transcriptSegments.text), ...videoConditions(latestOnly)))
					.orderBy(desc(videos.updatedAt), asc(videos.id), asc(transcriptSegments.idx))
					.limit(count)
					.offset(offset),
			);
			await folderMap;
			return found().map(({ text, start, video, unresolved }) => ({
				type: "transcript",
				id: video.id,
				title: video.title,
				snippet: snippetOf(text, q),
				t: start,
				path: pathOf(video.projectId),
				video: toSummary(video, unresolved),
			}));
		},
		frames: mediaFetcher("frames"),
		speech: mediaFetcher("speech"),
		shots: mediaFetcher("shots"),
	};

	// Fill the page type by type. Every remaining type is queried at once (each
	// for up to a full page plus one), so a search costs one round of queries
	// however many types it spans; the page is then cut from them in order.
	// When the page fills exactly at the end of a type, the next type's results
	// decide whether there is a next page, so the last page is never empty.
	const pending = Promise.all(
		types.slice(startIndex).map((type, i) => fetchers[type](i === 0 ? startOffset : 0, limit + 1)),
	);
	startWave();
	const [fetched] = await Promise.all([pending, folderMap]);
	let data: SearchHit[] = [];
	let nextCursor: string | null = null;
	for (let i = startIndex; i < types.length; i++) {
		const type = types[i] as SearchType;
		const offset = i === startIndex ? startOffset : 0;
		const hits = fetched[i - startIndex] ?? [];
		const remaining = limit - data.length;
		if (remaining === 0) {
			if (hits.length > 0) {
				nextCursor = encodeCursor({ t: type, o: 0 });
				break;
			}
			continue;
		}
		if (hits.length > remaining) {
			data.push(...hits.slice(0, remaining));
			nextCursor = encodeCursor({ t: type, o: offset + remaining });
			break;
		}
		data.push(...hits);
	}
	if (query.view === "compact") {
		// What an agent needs to pick a hit: no folder, video or comment objects,
		// the path cut to the folder the hit is in, and the video's id and kind.
		data = data.map(({ folder: _f, comment: _c, video, path, ...hit }) => ({
			...hit,
			path: path.slice(-1),
			...(video ? { kind: video.kind } : {}),
			...(video && hit.type !== "video" && !hit.videoId ? { videoId: video.id } : {}),
		}));
	} else {
		const onPage = data.flatMap((hit) => {
			const found = hit.type === "comment" ? commentRows.get(hit.id) : undefined;
			return found ? [found] : [];
		});
		if (onPage.length > 0 && commentHydration.rows) {
			const shaped = await hydrateLoadedComments(
				db,
				onPage.map((r) => r.row),
				onPage.map((r) => r.video),
				commentHydration.rows(),
			);
			const byComment = new Map(shaped.map((comment) => [comment.id, comment]));
			data = data.flatMap((hit) => {
				if (hit.type !== "comment") return [hit];
				const comment = byComment.get(hit.id);
				return comment ? [{ ...hit, comment }] : [];
			});
		}
	}
	return c.json({ data, nextCursor });
});
