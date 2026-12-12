// Timecodes: the one grammar every side reads (the API, the web app and the
// CLI), the formats every side writes, and SMPTE frame counting.
//
// Reading. A time is one of:
//   seconds        83.5
//   m:ss(.sss)     1:23.5     minutes may exceed 59 ("75:00")
//   mm:ss:ff       01:23:12   frames at the video's frame rate
//   hh:mm:ss:ff    01:01:23:12
//   hh:mm:ss.mmm   00:01:23.500 (the API's frame-free form)
// A ";" before the frames (drop-frame notation) is read like ":". Frames need
// a positive frame rate and must be under ceil(fps); seconds are under 60,
// and minutes too when hours are present. A three-part time is always
// mm:ss:ff, the shape the app displays, so what a user sees reads back.
//
// Results are rounded to the millisecond. A time with frames rounds up to the
// next millisecond, so it lands inside the frame it names: rounding down
// (2 frames at 24 fps is 0.08333 s, 0.083 s) would display as the frame
// before it.
//
// Parsing returns a result rather than throwing, so each side adapts it: the
// CLI turns `reason` into a usage error, the API into a 400.
//
// Pure functions only: this file runs in the Worker, the browser and Bun.

// ---------------------------------------------------------------------------
// Reading

export type TimecodeError = "malformed" | "frame_rate_unknown" | "out_of_range";

export type TimecodeResult =
	| { ok: true; seconds: number }
	| { ok: false; error: TimecodeError; reason: string };

/** The grammar in words, for help text, API docs and error messages. */
export const TIMECODE_FORMS =
	"seconds (83.5), m:ss (1:23.5), mm:ss:ff (1:23:12, frames at the video's frame rate), hh:mm:ss:ff (1:01:23:12) or hh:mm:ss.mmm (00:01:23.500)";

const SECONDS = /^\d+(\.\d+)?$/;
const MM_SS = /^(\d+):(\d{1,2}(?:\.\d+)?)$/;
const MM_SS_FF = /^(\d+):(\d{2})[:;](\d{1,3})$/;
const HH_MM_SS_FF = /^(\d+):(\d{2}):(\d{2})[:;](\d{1,3})$/;
const HH_MM_SS_MS = /^(\d+):(\d{2}):(\d{2}\.\d+)$/;

/** Matches every form of the grammar (field ranges are checked by parseTimecode). For schemas. */
export const TIMECODE_PATTERN = new RegExp(
	`^(?:${[SECONDS, MM_SS, MM_SS_FF, HH_MM_SS_FF, HH_MM_SS_MS].map((re) => re.source.slice(1, -1)).join("|")})$`,
);

/** True when the time has a frames field, so reading it needs the frame rate. */
export function needsFrameRate(input: string): boolean {
	const text = input.trim();
	return MM_SS_FF.test(text) || HH_MM_SS_FF.test(text);
}

const fail = (error: TimecodeError, reason: string): TimecodeResult => ({ ok: false, error, reason });

function done(seconds: number, roundUp: boolean, input: string): TimecodeResult {
	const ms = roundUp ? Math.ceil(seconds * 1000 - 1e-6) : Math.round(seconds * 1000);
	if (!Number.isFinite(ms)) return fail("out_of_range", `${input} is too large`);
	return { ok: true, seconds: ms / 1000 };
}

/** Seconds from a time in the grammar above. */
export function parseTimecode(input: string, frameRate?: number | null): TimecodeResult {
	const text = input.trim();
	if (SECONDS.test(text)) return done(Number(text), false, input);
	const mmss = MM_SS.exec(text);
	if (mmss) {
		const seconds = Number(mmss[2]);
		if (seconds >= 60) return fail("out_of_range", `seconds must be under 60 in ${input}`);
		return done(Number(mmss[1]) * 60 + seconds, false, input);
	}
	const hhmmss = HH_MM_SS_MS.exec(text);
	if (hhmmss) {
		const [hours, minutes, seconds] = hhmmss.slice(1).map(Number) as [number, number, number];
		if (minutes >= 60 || seconds >= 60) {
			return fail("out_of_range", `minutes and seconds must be under 60 in ${input}`);
		}
		return done(hours * 3600 + minutes * 60 + seconds, false, input);
	}
	const withHours = HH_MM_SS_FF.exec(text);
	const withFrames = withHours ?? MM_SS_FF.exec(text);
	if (withFrames) {
		const [hours, minutes, seconds, frames] = (
			withHours ? withHours.slice(1).map(Number) : [0, ...withFrames.slice(1).map(Number)]
		) as [number, number, number, number];
		if (!frameRate || !(frameRate > 0)) {
			return fail(
				"frame_rate_unknown",
				`${input} counts frames, but the video's frame rate is not known yet; give the time in seconds`,
			);
		}
		if (seconds >= 60) return fail("out_of_range", `seconds must be under 60 in ${input}`);
		if (withHours && minutes >= 60) return fail("out_of_range", `minutes must be under 60 in ${input}`);
		if (frames >= Math.ceil(frameRate)) {
			return fail(
				"out_of_range",
				`frame ${frames} is past the last frame of a second at ${frameRate} fps in ${input}`,
			);
		}
		return done(hours * 3600 + minutes * 60 + seconds + frames / frameRate, true, input);
	}
	return fail("malformed", `can't read the time "${input}"; use ${TIMECODE_FORMS}`);
}

/** Why a time can't be read, as a clause for an API error message. */
export function timecodeProblem(error: TimecodeError): string {
	if (error === "frame_rate_unknown") {
		return "the video's frame rate isn't known yet, so it can't take frames (mm:ss:ff or hh:mm:ss:ff)";
	}
	if (error === "out_of_range") {
		return "a field is out of range (minutes and seconds under 60, frames under the frame rate)";
	}
	return `use ${TIMECODE_FORMS}`;
}

// ---------------------------------------------------------------------------
// Writing

const pad = (value: number, width = 2) => String(value).padStart(width, "0");

/** Used when a video's frame rate isn't known yet (Mux fills it in when ready). */
export const FALLBACK_FRAME_RATE = 30;

/** A small nudge so a time that sits exactly on a frame boundary never floors
 * into the frame before it (5 / 23.976 * 23.976 can come out as 4.9999…). */
const FRAME_EPSILON = 1e-4;

/** Whole seconds on the player's clock at `seconds`, and the frame within that second. */
function frameClock(seconds: number, frameRate: number | null): { whole: number; frame: number } {
	const fps = frameRate && frameRate > 0 ? frameRate : FALLBACK_FRAME_RATE;
	const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
	const whole = Math.floor(safe + FRAME_EPSILON / fps);
	const frame = Math.min(Math.ceil(fps) - 1, Math.floor((safe - whole) * fps + FRAME_EPSILON));
	return { whole, frame: Math.max(0, frame) };
}

/** The clock (`mm:ss` or `hh:mm:ss`) and the frame count (`ff`) separately, for display. */
export function timecodeParts(seconds: number, frameRate: number | null, withHours = false) {
	const { whole, frame } = frameClock(seconds, frameRate);
	const hours = Math.floor(whole / 3600);
	const showHours = withHours || hours > 0;
	const minutes = showHours ? Math.floor((whole % 3600) / 60) : Math.floor(whole / 60);
	const secs = whole % 60;
	const clock = `${showHours ? `${pad(hours)}:` : ""}${pad(minutes)}:${pad(secs)}`;
	return { clock, frames: pad(frame) };
}

/**
 * The app's display timecode: `mm:ss:ff`, or `hh:mm:ss:ff` when `withHours`
 * (pass `duration >= 3600` so every timecode on a page has the same shape)
 * or past an hour. Seconds follow the player's clock and `ff` counts frames
 * within that second, so a 23.976 fps clip runs 00–23 and the timecode always
 * matches what the player shows. Without a frame rate, frames count at
 * FALLBACK_FRAME_RATE.
 */
export function formatTimecode(seconds: number, frameRate: number | null, withHours = false) {
	const { clock, frames } = timecodeParts(seconds, frameRate, withHours);
	return `${clock}:${frames}`;
}

/** A display timecode for screen readers: "1 minute 12 seconds, frame 11". */
export function spokenTimecode(seconds: number, frameRate: number | null) {
	const { whole, frame } = frameClock(seconds, frameRate);
	const hours = Math.floor(whole / 3600);
	const minutes = Math.floor((whole % 3600) / 60);
	const secs = whole % 60;
	const unit = (value: number, name: string) => `${value} ${name}${value === 1 ? "" : "s"}`;
	const parts = [
		hours > 0 ? unit(hours, "hour") : null,
		minutes > 0 ? unit(minutes, "minute") : null,
		unit(secs, "second"),
	].filter(Boolean);
	return `${parts.join(" ")}, frame ${frame}`;
}

/**
 * The API's timecode: always "HH:MM:SS:FF" with a frame rate (frames counted
 * at the rounded rate), else "HH:MM:SS.mmm" (also the WebVTT cue time).
 */
export function formatFullTimecode(totalSeconds: number, frameRate: number | null): string {
	const s = Math.max(0, totalSeconds);
	if (frameRate && frameRate > 0) {
		const whole = Math.floor(s);
		const hms = `${pad(Math.floor(whole / 3600))}:${pad(Math.floor((whole % 3600) / 60))}:${pad(whole % 60)}`;
		const fps = Math.round(frameRate);
		return `${hms}:${pad(Math.min(fps - 1, Math.floor((s - whole) * frameRate + 1e-6)))}`;
	}
	const ms = Math.round(s * 1000);
	const whole = Math.floor(ms / 1000);
	return `${pad(Math.floor(whole / 3600))}:${pad(Math.floor((whole % 3600) / 60))}:${pad(whole % 60)}.${pad(ms % 1000, 3)}`;
}

/** A length or a time: "3:25", or "1:02:03" past an hour. Whole seconds are floored, like the player's clock. */
export function formatDuration(seconds: number): string;
/** null when the length is unknown. */
export function formatDuration(seconds: number | null): string | null;
export function formatDuration(seconds: number | null): string | null {
	if (seconds === null) return null;
	if (!Number.isFinite(seconds)) return "0:00";
	const whole = Math.max(0, Math.floor(seconds));
	const hours = Math.floor(whole / 3600);
	const minutes = Math.floor((whole % 3600) / 60);
	const secs = whole % 60;
	return hours > 0 ? `${hours}:${pad(minutes)}:${pad(secs)}` : `${minutes}:${pad(secs)}`;
}

// ---------------------------------------------------------------------------
// SMPTE timecode (camera source timecode, timeline exports)

export type TimecodeRate = { timecodeRate: number; dropFrame: boolean };

const SMPTE = /^(\d{2}):(\d{2}):(\d{2})([:;])(\d{2,3})$/;

/** Frames dropped per minute in drop-frame counting: 2 at 30, 4 at 60. */
function droppedPerMinute(timecodeRate: number): number {
	return Math.round(timecodeRate / 15);
}

/** True for "HH:MM:SS:FF" (or ";FF"), the form timecodeToFrames reads. */
export function isSmpteTimecode(tc: string): boolean {
	return SMPTE.test(tc.trim());
}

/**
 * "HH:MM:SS:FF" (or ";FF") -> frames since 00:00:00:00 at a nominal timecode
 * rate, counting drop frame when `dropFrame` (or a ";" separator) and the
 * rate is a multiple of 30. null when malformed or a field is out of range.
 */
export function timecodeToFrames(tc: string, rate: TimecodeRate): number | null {
	const match = SMPTE.exec(tc.trim());
	if (!match) return null;
	const [h, m, s, f] = [match[1], match[2], match[3], match[5]].map(Number) as [
		number,
		number,
		number,
		number,
	];
	const fps = rate.timecodeRate;
	if (m > 59 || s > 59 || f >= fps) return null;
	const drop = rate.dropFrame || match[4] === ";";
	const totalMinutes = h * 60 + m;
	let frames = (totalMinutes * 60 + s) * fps + f;
	if (drop && fps % 30 === 0) {
		const d = droppedPerMinute(fps);
		if (s === 0 && f < d && m % 10 !== 0) return null; // those labels don't exist
		frames -= d * (totalMinutes - Math.floor(totalMinutes / 10));
	}
	return frames;
}

/** Frames since 00:00:00:00 -> "HH:MM:SS:FF" (";" before frames in drop frame). Wraps at 24 hours. */
export function framesToTimecode(frames: number, rate: TimecodeRate): string {
	const fps = rate.timecodeRate;
	const drop = rate.dropFrame && fps % 30 === 0;
	// 144 ten-minute blocks a day; each drops 9 minutes' worth of labels.
	const perDay = drop ? 144 * (10 * 60 * fps - 9 * droppedPerMinute(fps)) : 24 * 3600 * fps;
	let n = Math.floor(frames) % perDay;
	if (n < 0) n += perDay;
	if (drop) {
		const d = droppedPerMinute(fps);
		const per10 = 10 * 60 * fps - 9 * d;
		const perMinute = 60 * fps - d;
		const tens = Math.floor(n / per10);
		const rem = n % per10;
		n += 9 * d * tens + (rem > d ? d * Math.floor((rem - d) / perMinute) : 0);
	}
	const f = n % fps;
	const totalSeconds = Math.floor(n / fps);
	const s = totalSeconds % 60;
	const m = Math.floor(totalSeconds / 60) % 60;
	const h = Math.floor(totalSeconds / 3600) % 24;
	return `${pad(h)}:${pad(m)}:${pad(s)}${drop ? ";" : ":"}${pad(f)}`;
}
