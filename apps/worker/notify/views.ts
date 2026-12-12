// Seen-by: merging watch heartbeats into one record per user per video.
// Pure functions; apps/worker/api/social.ts does the reads and writes.
//
// A heartbeat carries the playhead (positionSeconds) and, optionally, the
// spans played since the last one. Without spans the server infers one from
// the previous position: when the last recorded heartbeat was under a minute
// ago and the playhead moved forward by at most 2x the time that passed (plus
// 2 s of slack). A seek or a long pause records the position only.
//
// Spans are clamped to [0, duration], sorted and merged (gaps under half a
// second close), and capped at MAX_RANGES by closing the smallest gaps.
// completed is sticky: `completed: true` or 95% coverage sets it for good.
// Writes are throttled: under 5 s since the last write, under 1 s of new
// coverage and no change to completed means nothing is written.
import { COMPLETED_FRACTION, VIEW_THROTTLE_MS } from "#shared/operations/social.ts";

export type Range = [number, number];

const MERGE_GAP_SECONDS = 0.5;
const MAX_RANGES = 500;
const INFER_WINDOW_MS = 60_000;
const MAX_SPEED = 2;
const SLACK_SECONDS = 2;
const MIN_NEW_COVERAGE_SECONDS = 1;

export type StoredView = {
	ranges: Range[];
	watchedSeconds: number;
	lastPositionSeconds: number;
	completed: boolean;
	lastSeenAt: number;
};

export type Heartbeat = {
	positionSeconds: number;
	watchedRanges?: readonly { start: number; end: number }[];
	completed?: boolean;
};

export type MergedView = {
	ranges: Range[];
	watchedSeconds: number;
	lastPositionSeconds: number;
	completed: boolean;
	percentWatched: number | null;
	/** false: throttled, nothing to write. */
	write: boolean;
};

function clamp(value: number, duration: number | null): number {
	const top = duration !== null && duration > 0 ? duration : Number.POSITIVE_INFINITY;
	return Math.min(Math.max(value, 0), top);
}

/** Sorted, merged, without empty spans. */
export function mergeRanges(ranges: readonly Range[]): Range[] {
	const sorted = ranges.filter(([s, e]) => e > s).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	const out: Range[] = [];
	for (const [start, end] of sorted) {
		const last = out[out.length - 1];
		if (last && start <= last[1] + MERGE_GAP_SECONDS) last[1] = Math.max(last[1], end);
		else out.push([start, end]);
	}
	return capRanges(out);
}

/** Close the smallest gaps until at most MAX_RANGES spans remain. */
function capRanges(ranges: Range[]): Range[] {
	const out = ranges.map(([s, e]): Range => [s, e]);
	while (out.length > MAX_RANGES) {
		let best = 1;
		for (let i = 2; i < out.length; i++) {
			const gap = (out[i]?.[0] ?? 0) - (out[i - 1]?.[1] ?? 0);
			const bestGap = (out[best]?.[0] ?? 0) - (out[best - 1]?.[1] ?? 0);
			if (gap < bestGap) best = i;
		}
		const prev = out[best - 1];
		const next = out[best];
		if (!prev || !next) break;
		prev[1] = Math.max(prev[1], next[1]);
		out.splice(best, 1);
	}
	return out;
}

export function coveredSeconds(ranges: readonly Range[]): number {
	return ranges.reduce((sum, [s, e]) => sum + (e - s), 0);
}

/** The span a position-only heartbeat implies, or null. */
export function inferRange(previous: StoredView | null, position: number, now: number): Range | null {
	if (!previous) return null;
	const elapsedMs = now - previous.lastSeenAt;
	if (elapsedMs <= 0 || elapsedMs > INFER_WINDOW_MS) return null;
	const moved = position - previous.lastPositionSeconds;
	if (moved <= 0 || moved > (elapsedMs / 1000) * MAX_SPEED + SLACK_SECONDS) return null;
	return [previous.lastPositionSeconds, position];
}

export function mergeHeartbeat(
	previous: StoredView | null,
	beat: Heartbeat,
	durationSeconds: number | null,
	now: number,
): MergedView {
	const duration = durationSeconds !== null && durationSeconds > 0 ? durationSeconds : null;
	const position = clamp(beat.positionSeconds, duration);
	const incoming: Range[] = beat.watchedRanges
		? beat.watchedRanges.map((r): Range => [clamp(r.start, duration), clamp(r.end, duration)])
		: [];
	if (!beat.watchedRanges) {
		const inferred = inferRange(previous, position, now);
		if (inferred) incoming.push(inferred);
	}
	const ranges = mergeRanges([...(previous?.ranges ?? []), ...incoming]);
	const watchedSeconds = coveredSeconds(ranges);
	const percentWatched = duration !== null ? Math.min(1, watchedSeconds / duration) : null;
	const completed =
		(previous?.completed ?? false) ||
		beat.completed === true ||
		(percentWatched !== null && percentWatched >= COMPLETED_FRACTION);
	const write =
		previous === null ||
		now - previous.lastSeenAt >= VIEW_THROTTLE_MS ||
		watchedSeconds - previous.watchedSeconds >= MIN_NEW_COVERAGE_SECONDS ||
		completed !== previous.completed;
	if (!write && previous) {
		return {
			ranges: previous.ranges,
			watchedSeconds: previous.watchedSeconds,
			lastPositionSeconds: previous.lastPositionSeconds,
			completed: previous.completed,
			percentWatched: duration !== null ? Math.min(1, previous.watchedSeconds / duration) : null,
			write: false,
		};
	}
	return { ranges, watchedSeconds, lastPositionSeconds: position, completed, percentWatched, write: true };
}
