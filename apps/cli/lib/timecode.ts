// Times on the command line (--at, --to, --in, --out) use the one timecode
// grammar in shared/timecode.ts; this turns its reasons into usage errors.
// Also the CLI's own m:ss.ss clock for showing a time.

import { parseTimecode } from "#shared/timecode.ts";
import { UsageError } from "./errors.ts";

/** Seconds (rounded to the millisecond). Throws a UsageError on anything else. */
export function parseTimeArg(input: string, frameRate?: number | null): number {
	const parsed = parseTimecode(input, frameRate);
	if (!parsed.ok) throw new UsageError(parsed.reason);
	return parsed.seconds;
}

/** m:ss.ss (or h:mm:ss.ss) for showing a time. */
export function formatClock(seconds: number): string {
	const total = Math.max(0, seconds);
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = (Math.floor((total % 60) * 100) / 100).toFixed(2).padStart(5, "0");
	return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}
