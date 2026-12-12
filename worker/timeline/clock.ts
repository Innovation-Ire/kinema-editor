// The source clock of an exported file: where its first frame sits in source
// timecode and how comment times (seconds into the file) map to frames.
//
// Positions are counted in VIDEO frames at the exact playback rate (24000/1001
// for 23.976p). Timecode strings use the camera's own counting (timecodeRate,
// drop frame), so half-step timecode (25 on 50p) still reads as the camera
// wrote it. For Sony FX3 23.976p footage both are the same: one 24 fps
// non-drop timecode frame per video frame.
//
// Every writer puts the record (sequence) start at the file's start timecode,
// so a marker's record timecode equals its source timecode; with no start
// timecode the file starts at 00:00:00:00.

import { exactRate, rationalRate, timecodeFramesAt, timecodeRateOf } from "#shared/camera.ts";
import { framesToTimecode, type TimecodeRate, timecodeToFrames } from "#shared/timecode.ts";
import type { TimelineExportInput, TimelineMarker } from "./types.ts";

export type SourceClock = {
	/** Exact playback rate as a fraction, e.g. 24000/1001. */
	video: { num: number; den: number };
	/** Video frames per second rounded: 24 for 23.976. */
	nominal: number;
	/** How the camera counts timecode. */
	tc: TimecodeRate;
	/** The file's first frame in video frames since 00:00:00:00. */
	startFrames: number;
	/** Length of the file in video frames: at least one, and covering every marker. */
	durationFrames: number;
	/** Whether the length came from the file (camera or duration) rather than the markers. */
	durationKnown: boolean;
};

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

/** Timecode counting with drop frame only where it exists (multiples of 30). */
function cleanRate(rate: TimecodeRate): TimecodeRate {
	return { timecodeRate: rate.timecodeRate, dropFrame: rate.dropFrame && rate.timecodeRate % 30 === 0 };
}

export function sourceClock(
	input: TimelineExportInput,
	markers: readonly TimelineMarker[] = [],
): SourceClock {
	const camera = input.camera;
	const playback = camera?.frameRate && camera.frameRate > 0 ? camera.frameRate : input.frameRate;
	const video = rationalRate(playback > 0 ? playback : 24);
	const nominal = Math.max(1, Math.round(video.num / video.den));
	const tc = cleanRate(
		timecodeRateOf(
			camera ?? { timecodeRate: null, dropFrame: null, frameRate: null },
			video.num / video.den,
		) ?? {
			timecodeRate: nominal,
			dropFrame: false,
		},
	);
	const startTc = camera?.startTimecode ? timecodeToFrames(camera.startTimecode, tc) : null;
	const startFrames = startTc === null ? 0 : Math.round((startTc * nominal) / tc.timecodeRate);

	let known: number | null = null;
	if (camera?.durationFrames && camera.durationFrames > 0) known = camera.durationFrames;
	else if (input.durationSeconds && input.durationSeconds > 0) {
		known = Math.max(1, Math.round(input.durationSeconds * exactRate(playback > 0 ? playback : 24)));
	}
	const clock: SourceClock = {
		video,
		nominal,
		tc,
		startFrames,
		durationFrames: 1,
		durationKnown: known !== null,
	};
	let end = known ?? 1;
	if (known === null) {
		for (const marker of markers) {
			const frames = markerFrames(clock, marker);
			end = Math.max(end, frames.out, frames.in + 1);
		}
	}
	clock.durationFrames = end;
	return clock;
}

/** Video frames from the start of the file to `seconds` (floored to the frame showing then). */
export function framesAt(clock: SourceClock, seconds: number): number {
	return timecodeFramesAt(seconds, clock.video.num / clock.video.den, clock.nominal);
}

/** Frames up to `seconds`, counting a frame it ends inside (the exclusive end of a range). */
function framesUntil(clock: SourceClock, seconds: number): number {
	return Math.max(0, Math.ceil((seconds * clock.video.num) / clock.video.den - 1e-6));
}

/** Absolute video frames (since 00:00:00:00) -> the camera's timecode string. */
export function timecodeOf(clock: SourceClock, absoluteFrames: number): string {
	return framesToTimecode(Math.floor((absoluteFrames * clock.tc.timecodeRate) / clock.nominal), clock.tc);
}

/** Timecode frames (camera counting) for absolute video frames. */
export function timecodeFramesOf(clock: SourceClock, absoluteFrames: number): number {
	return Math.floor((absoluteFrames * clock.tc.timecodeRate) / clock.nominal);
}

/** Video frames -> an exact rational seconds string, e.g. 1001/24000s ("0s" for zero). */
export function rationalSeconds(clock: SourceClock, frames: number): string {
	if (frames === 0) return "0s";
	const num = frames * clock.video.den;
	const den = clock.video.num;
	const divisor = gcd(Math.abs(num), den);
	return den / divisor === 1 ? `${num / divisor}s` : `${num / divisor}/${den / divisor}s`;
}

/**
 * A marker's frames relative to the start of the file: `in` is the frame
 * showing at its start; `out` is exclusive (== in for a moment; for a range,
 * past every frame the range touches, at least in + 1). Clamped into the file
 * when its length is known.
 */
export function markerFrames(clock: SourceClock, marker: TimelineMarker): { in: number; out: number } {
	let start = framesAt(clock, marker.startSeconds);
	let out =
		marker.durationSeconds > 0
			? Math.max(start + 1, framesUntil(clock, marker.startSeconds + marker.durationSeconds))
			: start;
	if (clock.durationKnown) {
		start = Math.min(start, clock.durationFrames - 1);
		out = Math.min(Math.max(out, start), clock.durationFrames);
	}
	return { in: start, out };
}
