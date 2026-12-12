// Detected shots -> shot spans, and carrying manual tags across a
// re-detection. Pure. The provider detects the shots (VideoProvider.shots;
// Mux's manifest is parsed in apps/worker/mux/client.ts).
import type { DetectedShot } from "../../video/provider.ts";

/** Mux's preview URLs are signed for about 7 days; refresh them a day early. */
export const PREVIEW_TTL_MS = 6 * 24 * 60 * 60 * 1000;

export type ShotSpanWithPreview = { idx: number; start: number; end: number; previewUrl: string | null };

/**
 * Shots as contiguous spans covering [0, duration): the first starts at 0,
 * each ends where the next starts. Shots at or past the end are dropped, as
 * are duplicates of a start time.
 */
export function shotSpans(shots: readonly DetectedShot[], durationSeconds: number): ShotSpanWithPreview[] {
	const kept: DetectedShot[] = [];
	for (const shot of shots) {
		if (shot.start >= durationSeconds) continue;
		const last = kept[kept.length - 1];
		if (last && Math.abs(last.start - shot.start) < 0.001) continue;
		kept.push(shot);
	}
	return kept.map((shot, idx) => ({
		idx,
		start: idx === 0 ? 0 : shot.start,
		end: kept[idx + 1]?.start ?? durationSeconds,
		previewUrl: shot.previewUrl,
	}));
}

type Span = { start: number; end: number };

/**
 * For each new shot, the old shot it overlaps most (index into `previous`),
 * or -1. Used to carry manual tags and people over to a re-detected video.
 */
export function inheritFrom(previous: readonly Span[], next: readonly Span[]): number[] {
	return next.map((shot) => {
		let best = -1;
		let bestOverlap = 0;
		previous.forEach((old, i) => {
			const overlap = Math.min(old.end, shot.end) - Math.max(old.start, shot.start);
			if (overlap > bestOverlap) {
				best = i;
				bestOverlap = overlap;
			}
		});
		return best;
	});
}
