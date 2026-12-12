// Formatting for the video page: byte sizes and relative times. Timecodes
// and durations are in shared/timecode.ts.

import { formatBytes as formatSize } from "#/lib/upload/format.ts";

/** Decimal units (88.4 GB), shared with the upload UI; a dash when unknown. */
export function formatBytes(bytes: number | null) {
	return bytes === null ? "—" : formatSize(bytes);
}

const RELATIVE = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
const ABSOLUTE = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

const RELATIVE_STEPS: [Intl.RelativeTimeFormatUnit, number][] = [
	["second", 60],
	["minute", 60],
	["hour", 24],
	["day", 7],
	["week", 4.35],
	["month", 12],
	["year", Number.POSITIVE_INFINITY],
];

export function formatRelativeTime(epochMs: number, now = Date.now()) {
	let delta = (epochMs - now) / 1000;
	if (Math.abs(delta) < 45) return "just now";
	for (const [unit, size] of RELATIVE_STEPS) {
		if (Math.abs(delta) < size) return RELATIVE.format(Math.round(delta), unit);
		delta /= size;
	}
	return ABSOLUTE.format(epochMs);
}

export function formatDateTime(epochMs: number) {
	return ABSOLUTE.format(epochMs);
}

export function initials(name: string) {
	const pieces = name.trim().split(/\s+/).filter(Boolean).slice(0, 2);
	if (pieces.length === 0) return "?";
	return pieces.map((piece) => piece[0]?.toUpperCase() ?? "").join("");
}
