// Which frames to sample, within Mux's thumbnail budget. Pure functions.
//
// Mux allows 1 thumbnail per 10 seconds of an asset's duration (10 for assets
// under 100 s) — https://www.mux.com/docs/guides/get-images-from-a-video.
// Indexing takes at most half of that, so the player's poster, the frames API
// and the UI keep the rest: about 3 frames a minute. Search results and shot
// thumbnails are signed for the same times and width as the indexed frames,
// so showing them asks Mux for nothing new.

/** Width of every indexed frame (and of the thumbnails shown for hits). */
export const FRAME_WIDTH = 640;
/** One extra frame per this many seconds in long shots. */
export const FRAME_SPACING_SECONDS = 20;
/** Upper bound per video: keeps one queue invocation under the subrequest limit. */
export const MAX_FRAMES_PER_VIDEO = 240;

export type ShotSpan = { start: number; end: number };

/** Mux's thumbnail allowance for an asset of this duration. */
export function muxThumbnailLimit(durationSeconds: number): number {
	return durationSeconds < 100 ? 10 : Math.floor(durationSeconds / 10);
}

/** The share of the allowance indexing may use: half, capped. */
export function frameBudget(durationSeconds: number): number {
	return Math.min(MAX_FRAMES_PER_VIDEO, Math.max(1, Math.floor(muxThumbnailLimit(durationSeconds) / 2)));
}

/** Seconds rounded to 0.01, the precision frames are keyed and signed at. */
export function roundTime(t: number): number {
	return Math.round(t * 100) / 100;
}

type Candidate = { t: number; shot: number; rank: number; length: number };

/**
 * Frame times for a video: the middle of every shot, plus one per 20 s in long
 * shots (evenly spread, so a 60 s shot gets 3). With no shots the whole video
 * is one shot. When that is more than the budget, every shot's middle frame
 * goes first (longest shots first), then the extras (again longest first).
 * Returns sorted, unique times in [0, duration).
 */
export function sampleFrameTimes(durationSeconds: number, shots: readonly ShotSpan[]): number[] {
	if (!(durationSeconds > 0)) return [];
	const spans = shots.length > 0 ? shots : [{ start: 0, end: durationSeconds }];
	const candidates: Candidate[] = [];
	spans.forEach((span, shot) => {
		const start = Math.max(0, span.start);
		const end = Math.min(durationSeconds, span.end);
		const length = end - start;
		if (!(length > 0)) return;
		const count = Math.max(1, Math.round(length / FRAME_SPACING_SECONDS));
		// Middle slot first, so the rank-0 frame is the one nearest the shot's middle.
		const middle = Math.floor(count / 2);
		for (let i = 0; i < count; i++) {
			candidates.push({
				t: roundTime(start + (length * (i + 0.5)) / count),
				shot,
				rank: i === middle ? 0 : 1 + Math.abs(i - middle),
				length,
			});
		}
	});
	candidates.sort((a, b) => a.rank - b.rank || b.length - a.length || a.t - b.t);
	const budget = frameBudget(durationSeconds);
	const picked = new Set<number>();
	for (const c of candidates) {
		if (picked.size >= budget) break;
		if (c.t < durationSeconds) picked.add(c.t);
	}
	return [...picked].sort((a, b) => a - b);
}

/** Index of the shot containing `t` (shots sorted by start), or -1. */
export function shotAt(shots: readonly ShotSpan[], t: number): number {
	for (let i = shots.length - 1; i >= 0; i--) {
		const shot = shots[i];
		if (shot && t >= shot.start) return t < shot.end || i === shots.length - 1 ? i : -1;
	}
	return -1;
}
