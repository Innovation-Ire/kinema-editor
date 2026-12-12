// Captions as transcripts, provider-neutral: WebVTT -> cues, and cues -> WebVTT,
// SubRip or plain text. Providers fetch a text track's WebVTT and parse it
// here (VideoProvider.fetchTranscript).
import type { TranscriptCue } from "#shared/contract.ts";

/** `[hh:]mm:ss.ttt` -> seconds; hours may run past two digits. */
function parseTimestamp(raw: string): number | null {
	const match = /^(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/.exec(raw.trim());
	if (!match) return null;
	const [, h, m, s, frac = "0"] = match;
	// Sum whole milliseconds so 00:00:01.840 is 1.84, not 1.8399999999999999.
	const ms = Number(h ?? 0) * 3_600_000 + Number(m) * 60_000 + Number(s) * 1000 + Number(frac.padEnd(3, "0"));
	return ms / 1000;
}

const ENTITIES: Record<string, string> = {
	"&amp;": "&",
	"&lt;": "<",
	"&gt;": ">",
	"&quot;": '"',
	"&apos;": "'",
	"&#39;": "'",
	"&nbsp;": " ",
	"&lrm;": "",
	"&rlm;": "",
};

/** Cue payload -> plain text: drop markup (`<v Speaker>`, `<c>`, inline timestamps), decode entities, one line. */
function cueText(lines: readonly string[]): string {
	const payload = lines.join(" ");
	// Read text runs from the original cue. Decoded entities are literal text, never markup.
	let text = "";
	let start = 0;
	while (start < payload.length) {
		const open = payload.indexOf("<", start);
		if (open === -1) break;
		const close = payload.indexOf(">", open + 1);
		if (close === -1) break;
		text += payload.slice(start, open);
		start = close + 1;
	}
	return (text + payload.slice(start))
		.replace(/&(?:amp|lt|gt|quot|apos|#39|nbsp|lrm|rlm);/g, (e) => ENTITIES[e] ?? e)
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * WebVTT -> cues. Skips the header, NOTE/STYLE/REGION blocks and cue ids; joins
 * a multi-line cue's lines with a space; drops cues with no text.
 */
export function parseVtt(vtt: string, keepSpeakers = false): TranscriptCue[] {
	const blocks = vtt
		.replace(/^﻿/, "")
		.replace(/\r\n?/g, "\n")
		.split(/\n[ \t]*\n/);
	const cues: TranscriptCue[] = [];
	for (const block of blocks) {
		const lines = block.split("\n");
		const timing = lines.findIndex((line) => line.includes("-->"));
		if (timing < 0) continue;
		const [startRaw = "", rest = ""] = (lines[timing] ?? "").split("-->");
		const start = parseTimestamp(startRaw);
		const end = parseTimestamp(rest.trim().split(/\s+/)[0] ?? "");
		if (start === null || end === null) continue;
		const text = cueText(lines.slice(timing + 1));
		if (text) {
			const speaker = lines[timing + 1]?.match(/^<v\s+([^>]+)>/)?.[1]?.trim();
			cues.push({ start, end, text, ...(keepSpeakers && speaker ? { speaker: cueText([speaker]) } : {}) });
		}
	}
	return cues;
}

/** HH:MM:SS.mmm (WebVTT) or HH:MM:SS,mmm (SubRip). */
function formatTimestamp(seconds: number, separator: "." | "," = "."): string {
	const ms = Math.max(0, Math.round(seconds * 1000));
	const h = Math.floor(ms / 3_600_000);
	const m = Math.floor((ms % 3_600_000) / 60_000);
	const s = Math.floor((ms % 60_000) / 1000);
	const pad = (n: number, width = 2) => String(n).padStart(width, "0");
	return `${pad(h)}:${pad(m)}:${pad(s)}${separator}${pad(ms % 1000, 3)}`;
}

/** Cues -> a clean WebVTT document. */
export function cueLabel(cue: TranscriptCue) {
	return cue.speaker ? `${cue.speaker}: ${cue.text}` : cue.text;
}
export function formatVtt(cues: readonly TranscriptCue[]): string {
	const body = cues.map((c) => {
		const text = c.text.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
		const speaker = c.speaker?.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
		return `${formatTimestamp(c.start)} --> ${formatTimestamp(c.end)}\n${speaker ? `<v ${speaker}>${text}</v>` : text}`;
	});
	return `WEBVTT\n\n${body.join("\n\n")}${body.length ? "\n" : ""}`;
}

/** Cues -> a SubRip (.srt) document: numbered cues, comma milliseconds, a blank line between. */
export function formatSrt(cues: readonly TranscriptCue[]): string {
	return cues
		.map(
			(c, i) =>
				`${i + 1}\n${formatTimestamp(c.start, ",")} --> ${formatTimestamp(c.end, ",")}\n${cueLabel(c)}\n`,
		)
		.join("\n");
}

/** The cues overlapping [from, to] seconds (either bound optional). */
export function cuesBetween(
	cues: readonly TranscriptCue[],
	from: number | undefined,
	to: number | undefined,
): TranscriptCue[] {
	return cues.filter((c) => (from === undefined || c.end > from) && (to === undefined || c.start < to));
}

/** The transcript as one paragraph. */
export function cuesToText(cues: readonly TranscriptCue[]): string {
	return cues.map(cueLabel).join(" ");
}
