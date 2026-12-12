// Display formatting for folder pages.
import type { Video } from "#shared/contract.ts";

const SAME_YEAR = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });
const OTHER_YEAR = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric" });
const FULL = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * When something happened, in a form that never reads as a length: "Just
 * now", "5 min ago" and "3 h ago" within a day, then "Yesterday", then
 * "9 Dec" (with the year when it isn't this one). `inline` lowercases the
 * words for use mid-sentence ("Updated yesterday"). Pair it with
 * formatFullDate in a title for the exact time.
 */
export function formatShortDate(ms: number, { inline = false }: { inline?: boolean } = {}) {
	const date = new Date(ms);
	const now = new Date();
	const ago = now.getTime() - ms;
	const word = (text: string) => (inline ? text.toLowerCase() : text);
	if (ago < DAY_MS) {
		if (ago < MINUTE_MS) return word("Just now");
		if (ago < HOUR_MS) return `${Math.floor(ago / MINUTE_MS)} min ago`;
		return `${Math.floor(ago / HOUR_MS)} h ago`;
	}
	const yesterday = new Date(now);
	yesterday.setDate(now.getDate() - 1);
	if (date.toDateString() === yesterday.toDateString()) return word("Yesterday");
	return date.getFullYear() === now.getFullYear() ? SAME_YEAR.format(date) : OTHER_YEAR.format(date);
}

export function formatFullDate(ms: number) {
	return FULL.format(new Date(ms));
}

/** "1080p" or "4K": the original's size as the uploader probed it, else what Mux reported. */
export function resolutionLabel(video: Video) {
	const width = video.source.width ?? video.width;
	const height = video.source.height ?? video.height;
	if (!width || !height) return null;
	const short = Math.min(width, height);
	if (short >= 2160) return "4K";
	return `${short}p`;
}

/** "H.264 · 4K · 23.976 fps", from whatever Mux has reported so far. */
export function formatVideoFormat(video: Video) {
	const parts = [
		video.codec,
		resolutionLabel(video),
		video.frameRate ? `${Number(video.frameRate.toFixed(3))} fps` : null,
	].filter((part): part is string => Boolean(part));
	return parts.length > 0 ? parts.join(" · ") : null;
}

/** The file name a raw clip is known by, falling back to its title. */
export function videoFileName(video: Video) {
	return video.source.filename ?? video.proxy.filename ?? video.title;
}

export function titleFromFileName(name: string) {
	const dot = name.lastIndexOf(".");
	const base = dot > 0 ? name.slice(0, dot) : name;
	return base.trim().slice(0, 200) || "Untitled";
}

export function pluralize(count: number, one: string, many = `${one}s`) {
	return `${count} ${count === 1 ? one : many}`;
}
