// Text helpers shared by the timeline writers: marker labels and notes, XML
// escaping, ASCII-safe EDL text and file names.

import type { TimelineExportInput, TimelineMarker } from "./types.ts";

/** Longest marker label written. */
export const MARKER_LABEL_LENGTH = 60;

/** The marker's short label: its name, else the note's first line, at most 60 characters. */
export function markerLabel(marker: TimelineMarker): string {
	const source = marker.name.trim() || marker.note.trim();
	const firstLine = source.split(/\r?\n/, 1)[0]?.trim() ?? "";
	const chars = Array.from(firstLine);
	return chars.length > MARKER_LABEL_LENGTH
		? `${chars.slice(0, MARKER_LABEL_LENGTH - 1).join("")}…`
		: firstLine;
}

/**
 * The note as an editor reads it in an NLE: the comment, its author (and
 * "resolved"), replies, the link back, and a "kinema:<id>" line that a reader
 * can use to find the comment again.
 */
export function markerNoteText(marker: TimelineMarker): string {
	const lines = [marker.note.trim(), "", `— ${marker.author}${marker.resolved ? " (resolved)" : ""}`];
	for (const reply of marker.replies) lines.push(`↳ ${reply.author}: ${reply.text.trim()}`);
	if (marker.url) lines.push(marker.url);
	lines.push(`kinema:${marker.id}`);
	return lines.join("\n");
}

/** File name without directories or a URL's query. */
export function basename(path: string): string {
	const clean = path.split(/[?#]/, 1)[0] ?? path;
	const base = clean.split(/[\\/]/).pop() ?? clean;
	try {
		return decodeURIComponent(base);
	} catch {
		return base;
	}
}

/** "C0013.MP4" -> "C0013". Only a short trailing extension is removed. */
export function stripExtension(name: string): string {
	return name.replace(/\.[A-Za-z0-9]{1,5}$/, "");
}

/** The clip's name in an NLE: camera clip name, else the file name's stem, else the title. */
export function clipNameOf(input: TimelineExportInput): string {
	return (
		input.camera?.clipName ??
		(input.filename ? stripExtension(basename(input.filename)) : null) ??
		input.title
	);
}

/** Drops characters XML 1.0 can't carry: C0 controls other than tab/LF/CR, lone surrogates, U+FFFE/U+FFFF. */
function stripXmlInvalid(value: string): string {
	let out = "";
	for (const ch of value) {
		const code = ch.codePointAt(0) ?? 0;
		const control = code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d;
		const surrogate = code >= 0xd800 && code <= 0xdfff;
		if (!control && !surrogate && code !== 0xfffe && code !== 0xffff) out += ch;
	}
	return out;
}

/** Escapes text content (all five predefined entities, so it is safe in attributes too). */
export function xmlText(value: string): string {
	return stripXmlInvalid(value)
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

/** Escapes an attribute value; tab and line breaks become character references so they survive normalisation. */
export function xmlAttr(value: string): string {
	return xmlText(value).replace(/\t/g, "&#9;").replace(/\n/g, "&#10;").replace(/\r/g, "&#13;");
}

/**
 * One line of printable ASCII for EDLs (CMX3600 is ASCII; Resolve and Avid
 * mishandle other characters): accents folded, other characters become "?",
 * line breaks and tabs become spaces, `extraBanned` characters are removed.
 */
export function asciiLine(value: string, extraBanned = ""): string {
	let text = value
		.normalize("NFKD")
		.replace(/[̀-ͯ]/g, "")
		.replace(/[\r\n\t]+/g, " ")
		.replace(/[‘’]/g, "'")
		.replace(/[“”]/g, '"')
		.replace(/[–—]/g, "-")
		.replace(/[^\x20-\x7E]/g, "?");
	for (const ch of extraBanned) text = text.split(ch).join("");
	return text.replace(/ {2,}/g, " ").trim();
}
