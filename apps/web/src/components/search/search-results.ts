// Turns the search API's hits into the page's rows: one row per video,
// carrying every timed hit inside it (comments, spoken words, moments in
// the picture, shot tags), plus the folders whose names match. Pure, so
// the grouping and the tabs' counts can be tested without a browser.
import type { Hit, HitKind } from "#/components/molecules/search/hit-chip.tsx";
import { projectPath, videoPath } from "#/components/shell/paths.ts";
import type { Breadcrumb, SearchHit, VideoSummary } from "#shared/contract.ts";

export const SEARCH_TABS = ["all", "visual", "speech", "comments", "names"] as const;
export type SearchTab = (typeof SEARCH_TABS)[number];

export const SEARCH_TAB_LABELS: Record<SearchTab, string> = {
	all: "All",
	visual: "Visual",
	speech: "Speech",
	comments: "Comments",
	names: "Names",
};

const TAB_KINDS: Record<Exclude<SearchTab, "all" | "names">, readonly HitKind[]> = {
	visual: ["picture", "tag", "person"],
	speech: ["speech"],
	comments: ["comment"],
};

export type FolderResult = { id: string; name: string; path: string | null; href: string };

export type VideoResult = {
	id: string;
	title: string;
	path: string | null;
	video: VideoSummary | null;
	/* The title itself matched. */
	nameMatch: boolean;
	/* Best first: moments by score, then comments and words by time. */
	hits: Hit[];
	/* The best moment's still, when the media index found one. */
	thumbnailUrl: string | null;
	score: number;
};

export type SearchRows = { folders: FolderResult[]; videos: VideoResult[] };

function trail(path: readonly Breadcrumb[], selfId: string) {
	const names = path.filter((crumb) => crumb.id !== selfId).map((crumb) => crumb.name);
	return names.length > 0 ? names.join(" / ") : null;
}

function momentKind(hit: SearchHit): HitKind {
	if (hit.type === "speech" || hit.source === "speech") return "speech";
	if (hit.source === "tag") return "tag";
	if (hit.source === "person") return "person";
	return "picture";
}

/* The video at a moment: `?t=` seconds, `?end=` when the hit is a span
   (the video page selects it), and the comment to open. */
export function momentHref(
	teamSlug: string,
	videoId: string,
	t: number | null,
	commentId?: string,
	end?: number | null,
) {
	const params = new URLSearchParams();
	if (commentId) params.set("comment", commentId);
	if (t !== null) params.set("t", t.toFixed(3));
	if (t !== null && end != null && end > t) params.set("end", end.toFixed(3));
	const query = params.toString();
	return `${videoPath(teamSlug, videoId)}${query ? `?${query}` : ""}`;
}

export function groupResults(
	teamSlug: string,
	names: readonly SearchHit[],
	moments: readonly SearchHit[],
): SearchRows {
	const folders: FolderResult[] = [];
	const videos = new Map<string, VideoResult & { order: number }>();
	let order = 0;

	const rowFor = (videoId: string, hit: SearchHit) => {
		let row = videos.get(videoId);
		if (!row) {
			row = {
				id: videoId,
				title: hit.video?.title ?? hit.title,
				path: trail(hit.path, videoId),
				video: hit.video ?? null,
				nameMatch: false,
				hits: [],
				thumbnailUrl: null,
				score: 0,
				order: order++,
			};
			videos.set(videoId, row);
		}
		if (!row.video && hit.video) row.video = hit.video;
		return row;
	};

	for (const hit of moments) {
		const videoId = hit.videoId ?? hit.video?.id ?? hit.id;
		const row = rowFor(videoId, hit);
		const t = hit.t ?? 0;
		row.hits.push({
			id: `${hit.type}:${hit.shotId ?? ""}:${t}:${hit.source ?? ""}`,
			kind: momentKind(hit),
			t,
			end: hit.end ?? null,
			snippet: hit.snippet,
			href: momentHref(teamSlug, videoId, t, undefined, hit.end),
		});
		if (row.thumbnailUrl === null && hit.thumbnailUrl) row.thumbnailUrl = hit.thumbnailUrl;
		row.score = Math.max(row.score, hit.score ?? 0);
	}

	const timed: Array<{ row: VideoResult; hit: Hit }> = [];
	for (const hit of names) {
		if (hit.type === "folder") {
			folders.push({
				id: hit.id,
				name: hit.title,
				path: trail(hit.path, hit.id),
				href: projectPath(teamSlug, hit.id),
			});
		} else if (hit.type === "video") {
			rowFor(hit.id, hit).nameMatch = true;
		} else if (hit.type === "comment" || hit.type === "transcript") {
			const videoId = hit.comment?.videoId ?? hit.video?.id ?? hit.id;
			const t = hit.t ?? hit.comment?.timestampSeconds ?? 0;
			const comment = hit.type === "comment" ? hit.comment : undefined;
			timed.push({
				row: rowFor(videoId, hit),
				hit: {
					id: `${hit.type}:${comment?.id ?? ""}:${t}`,
					kind: comment ? "comment" : "speech",
					t,
					end: comment?.range?.end ?? null,
					snippet: hit.snippet ?? comment?.text ?? null,
					href: momentHref(teamSlug, videoId, t, comment?.id, comment?.range?.end),
				},
			});
		}
	}
	/* Words and comments follow the moments, in time order. */
	timed.sort((a, b) => a.hit.t - b.hit.t);
	for (const { row, hit } of timed) row.hits.push(hit);

	const rows = [...videos.values()].sort(
		(a, b) =>
			Number(b.nameMatch) - Number(a.nameMatch) ||
			b.score - a.score ||
			b.hits.length - a.hits.length ||
			a.order - b.order,
	);
	return { folders, videos: rows.map(({ order: _order, ...row }) => row) };
}

/* What a tab shows: its rows, with each row's chips narrowed to the tab's
   kinds. A tab's count is the rows it shows (principle 15). */
export function rowsForTab(rows: SearchRows, tab: SearchTab): SearchRows {
	if (tab === "all") return rows;
	if (tab === "names") {
		return {
			folders: rows.folders,
			videos: rows.videos.filter((row) => row.nameMatch).map((row) => ({ ...row, hits: [] })),
		};
	}
	const kinds = TAB_KINDS[tab];
	return {
		folders: [],
		videos: rows.videos
			.map((row) => ({ ...row, hits: row.hits.filter((hit) => kinds.includes(hit.kind)) }))
			.filter((row) => row.hits.length > 0),
	};
}

export function tabCount(rows: SearchRows, tab: SearchTab) {
	const shown = rowsForTab(rows, tab);
	return shown.folders.length + shown.videos.length;
}
