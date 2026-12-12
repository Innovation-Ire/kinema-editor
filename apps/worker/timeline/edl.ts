// CMX3600 EDL: writer for a timeline (model.ts: review notes, stringouts)
// and reader for edit timelines.
//
// Writer: one cut event per clip (`AA/V` when it carries audio, else `V`),
// every timecode at the timeline's rate and counting, then `* FROM CLIP
// NAME:`, `* SOURCE FILE:` (when the file is known), `* COMMENT:` (the clip's
// note) and one Avid locator per marker: `* LOC: <timecode> <COLOUR> <text>`.
// This is the form Avid Media Composer writes and the OpenTimelineIO
// cmx_3600 adapter reads and writes (otio-cmx3600-adapter, cmx_3600.py
// `_generate_comment_lines` and tests/sample_data/screening_example.edl:
// `* LOC: 01:00:01:14 RED     ANIM FIX NEEDED`). Avid's locator timecode is
// the record timecode; the OTIO adapter reads it as the clip's media time.
// Both agree for review notes because their record side starts at the
// file's start timecode (record == source).
//
// The "resolve_markers" style is DaVinci Resolve's "Timeline Markers to EDL"
// form instead, read by Timelines > Import > Timeline Markers from EDL
// (Resolve manual, "Exporting Timeline Markers to EDL"; sample export in
// github.com/shellshape/chapterize README): one one-frame event per marker
// with reel 001, followed by ` |C:ResolveColorBlue |M:<name> |D:<duration
// frames>`. The two can't share one file: the Resolve form spends one event
// per marker, which a normal EDL import would read as clips.
//
// Text is folded to printable ASCII (EDLs are ASCII; Resolve rejects some
// characters), and a marker's author and id ride in its text: `<label>
// (<author>) [kinema:<id>]`.
//
// Reader: CMX3600 events with FCM: DROP FRAME / NON-DROP FRAME (per event),
// `* FROM CLIP NAME:`, `* TO CLIP NAME:`, `* SOURCE FILE:`, `* FROM CLIP:` /
// `* FROM FILE:`, dissolves and wipes (`D 012`, `W001 030`), key events,
// audio channels (A, A2, AA, B, AA/V), and BL/BLACK/BARS events (skipped). AX
// is a placeholder reel, so the clip is named by its comments.

import { type TimecodeRate, timecodeToFrames } from "#shared/timecode.ts";
import { type ClipMarker, editOffset, type Timeline, timecodeAt } from "./model.ts";
import { AUDIO_TRACK_PREFIX, dedupeAudio } from "./parsed.ts";
import { asciiLine, basename } from "./text.ts";
import { MAX_TIMELINE_ITEMS, type ParsedClip, type ParsedTimeline, TimelineParseError } from "./types.ts";

// ---------------------------------------------------------------------------
// Writer

export type EdlStyle = "cmx3600" | "resolve_markers";

export type EdlOptions = {
	style?: EdlStyle;
	/**
	 * Write each clip's markers as Avid locators (default). A stringout
	 * carries its select in the event's COMMENT line instead.
	 */
	locators?: boolean;
};

/** Longest TITLE written (CMX3600 allows 70 characters after "TITLE: "). */
const TITLE_LENGTH = 70;

/** `<label> (<author>) [kinema:<id>]` in ASCII without `|`, which the Resolve form uses as a separator. */
export function edlMarkerText(marker: Pick<ClipMarker, "name" | "author" | "id">): string {
	const label = asciiLine(marker.name, "|[]");
	const author = marker.author ? asciiLine(marker.author, "|()[]") : "";
	const id = marker.id?.replace(/[^A-Za-z0-9_.:-]/g, "") ?? "";
	return `${label}${author ? ` (${author})` : ""}${marker.id !== null ? ` [kinema:${id}]` : ""}`;
}

/** RED -> ResolveColorRed: Resolve's marker colours carry the OTIO names. */
function resolveColor(color: string): string {
	return `ResolveColor${color.charAt(0).toUpperCase()}${color.slice(1).toLowerCase()}`;
}

function eventLine(
	event: number,
	reel: string,
	track: string,
	timecodes: [string, string, string, string],
): string {
	return `${String(event).padStart(3, "0")}  ${reel.padEnd(8)} ${track.padEnd(5)} C        ${timecodes.join(" ")}`;
}

export function toEdl(timeline: Timeline, options: EdlOptions = {}): string {
	const tc = (frames: number) => timecodeAt(timeline, frames);
	const lines = [
		`TITLE: ${asciiLine(timeline.name).slice(0, TITLE_LENGTH) || "Kinema"}`,
		`FCM: ${timeline.tc.dropFrame ? "DROP FRAME" : "NON-DROP FRAME"}`,
		"",
	];

	if (options.style === "resolve_markers") {
		let event = 0;
		for (const clip of timeline.clips) {
			for (const marker of clip.markers) {
				const offset = editOffset(timeline, clip, marker.range.start);
				const source = clip.edit.sourceIn + offset;
				const record = clip.edit.recordIn + offset;
				// Resolve's own export ends the event line with two spaces.
				event += 1;
				lines.push(
					`${eventLine(event, "001", "V", [tc(source), tc(source + 1), tc(record), tc(record + 1)])}  `,
				);
				lines.push(
					` |C:${resolveColor(marker.color)} |M:${edlMarkerText(marker)} |D:${Math.max(1, marker.range.duration)}`,
				);
				lines.push("");
			}
		}
		return lines.join("\r\n");
	}

	for (const [index, clip] of timeline.clips.entries()) {
		const { sourceIn, recordIn, duration } = clip.edit;
		lines.push(
			eventLine(index + 1, clip.reel, clip.audio ? "AA/V" : "V", [
				tc(sourceIn),
				tc(sourceIn + duration),
				tc(recordIn),
				tc(recordIn + duration),
			]),
		);
		lines.push(`* FROM CLIP NAME: ${asciiLine(clip.sourceName)}`);
		if (clip.media.file) lines.push(`* SOURCE FILE: ${asciiLine(clip.media.file)}`);
		if (clip.note) lines.push(`* COMMENT: ${asciiLine(clip.note)}`);
		if (options.locators !== false) {
			for (const marker of clip.markers) {
				const record = clip.edit.recordIn + editOffset(timeline, clip, marker.range.start);
				lines.push(`* LOC: ${tc(record)} ${marker.color.padEnd(7)} ${edlMarkerText(marker)}`);
			}
		}
		lines.push("");
	}
	return lines.join("\r\n");
}

// ---------------------------------------------------------------------------
// Reader

export type EdlParseOptions = {
	/** The timeline's frame rate (23.976 -> 24 fps timecode). Inferred from the timecodes when absent. */
	frameRate?: number;
};

/** Largest EDL read. */
const MAX_EDL_BYTES = 10 * 1024 * 1024;

const TIMECODE_TOKEN = /^\d{1,2}:\d{2}:\d{2}[:;.]\d{2,3}$/;
const GENERATOR_REELS = new Set(["BL", "BLK", "BLACK", "BARS"]);
const TRANSITION = /^(?:C|D|W\d{3}|K|KB|KO)$/;

/** One line of the current event; `tail` marks a transition's outgoing side. */
type Pending = { event: string; clip: ParsedClip; generator: boolean; zeroLength: boolean; tail: boolean };

type EventFields = {
	event: string;
	reel: string;
	channel: string;
	transition: string;
	transitionFrames: number;
	timecodes: [string, string, string, string];
};

function splitEvent(line: string, lineNumber: number): EventFields {
	const tokens = line.trim().split(/\s+/);
	// "K B" / "K O" (key background / key out) written as two tokens.
	if (tokens[3] === "K" && (tokens[4] === "B" || tokens[4] === "O")) tokens.splice(3, 2, `K${tokens[4]}`);
	if (tokens.length !== 8 && tokens.length !== 9) {
		throw new TimelineParseError(
			`Expected an event with 8 fields (cut) or 9 (transition with duration), found ${tokens.length}: "${line.trim()}".`,
			lineNumber,
		);
	}
	const [event = "", reel = "", channel = "", transition = ""] = tokens;
	if (!TRANSITION.test(transition)) {
		throw new TimelineParseError(
			`Unknown edit type "${transition}" (expected C, D, Wnnn, K, KB or KO).`,
			lineNumber,
		);
	}
	let transitionFrames = 0;
	if (tokens.length === 9) {
		if (!/^\d{1,4}$/.test(tokens[4] ?? "")) {
			throw new TimelineParseError(
				`Expected a transition duration in frames, found "${tokens[4]}".`,
				lineNumber,
			);
		}
		transitionFrames = Number(tokens[4]);
		if (transition === "C") {
			throw new TimelineParseError("A cut (C) takes no transition duration.", lineNumber);
		}
	}
	const timecodes = tokens.slice(-4) as [string, string, string, string];
	for (const tc of timecodes) {
		if (!TIMECODE_TOKEN.test(tc) && !/^\d+$/.test(tc)) {
			throw new TimelineParseError(`"${tc}" is not a timecode (HH:MM:SS:FF).`, lineNumber);
		}
	}
	return { event, reel, channel, transition, transitionFrames, timecodes };
}

/** The smallest common timecode rate above every frames field, when the caller didn't give one. */
function inferRate(lines: readonly string[], drop: boolean): number {
	let maxFrame = 0;
	for (const line of lines) {
		if (!/^\s*\d+\s/.test(line)) continue;
		for (const token of line.trim().split(/\s+/)) {
			const match = /^\d{1,2}:\d{2}:\d{2}[:;.](\d{2,3})$/.exec(token);
			if (match) maxFrame = Math.max(maxFrame, Number(match[1]));
		}
	}
	const rates = drop ? [30, 60] : [24, 25, 30, 48, 50, 60, 120];
	return rates.find((rate) => rate > maxFrame) ?? maxFrame + 1;
}

function channelInfo(channel: string): { video: boolean; track: string } | null {
	const code = channel.toUpperCase();
	if (/^V\d*$/.test(code)) return { video: true, track: code };
	if (code === "B" || /^(?:A\d*|AA)\/V$/.test(code)) return { video: true, track: "V" };
	if (code === "A" || code === "AA") return { video: false, track: "A1" };
	if (/^A\d+$/.test(code)) return { video: false, track: code };
	return null;
}

/** Reads a CMX3600 EDL. Throws TimelineParseError (with the line number) when malformed. */
export function parseEdl(text: string, opts: EdlParseOptions = {}): ParsedTimeline {
	if (typeof text !== "string") throw new TimelineParseError("Expected EDL text.");
	if (text.length > MAX_EDL_BYTES) throw new TimelineParseError(`EDL is larger than ${MAX_EDL_BYTES} bytes.`);
	const lines = text.replace(/^﻿/, "").split(/\r\n|\r|\n/);
	const warnings: string[] = [];

	const firstFcm = lines.find((line) => /^\s*FCM:/i.test(line));
	const firstDrop = firstFcm ? /\bDROP FRAME\b/i.test(firstFcm) && !/NON-DROP/i.test(firstFcm) : false;
	let timecodeRate: number;
	if (opts.frameRate !== undefined) {
		if (!Number.isFinite(opts.frameRate) || opts.frameRate <= 0) {
			throw new TimelineParseError(`frameRate must be a positive number, got ${opts.frameRate}.`);
		}
		timecodeRate = Math.round(opts.frameRate);
	} else {
		timecodeRate = inferRate(lines, firstDrop);
		warnings.push(`No frame rate given; read the timecodes as ${timecodeRate} fps.`);
	}

	let name: string | null = null;
	let drop = firstDrop;
	let events = 0;
	const clips: ParsedClip[] = [];
	let current: Pending[] = [];

	const flush = () => {
		for (const pending of current) {
			if (pending.generator || pending.zeroLength) continue;
			const clip = pending.clip;
			const previous = clips[clips.length - 1];
			// A transition's outgoing tail (or a cut that carries on from the same source)
			// continues the previous event: merge. The tail's own reel is not trusted, as some
			// EDLs label it with the incoming reel; contiguity in source and record decides.
			const contiguous =
				previous !== undefined &&
				previous.track === clip.track &&
				previous.sourceOut === clip.sourceIn &&
				previous.recordOut === clip.recordIn;
			const sameSource =
				previous !== undefined &&
				previous.reel === clip.reel &&
				(previous.name === clip.name || clip.name === null);
			if (previous && contiguous && (pending.tail || sameSource)) {
				previous.sourceOut = clip.sourceOut;
				previous.recordOut = clip.recordOut;
				previous.filename ??= clip.filename;
				continue;
			}
			clips.push(clip);
		}
		current = [];
	};

	const frames = (tc: string, rate: TimecodeRate, lineNumber: number): number => {
		if (/^\d+$/.test(tc)) return Number(tc);
		const value = timecodeToFrames(tc.replace(".", ":"), rate);
		if (value === null) {
			throw new TimelineParseError(
				`"${tc}" is not a valid ${rate.dropFrame ? "drop-frame " : ""}timecode at ${rate.timecodeRate} fps.`,
				lineNumber,
			);
		}
		return value;
	};

	for (const [index, raw] of lines.entries()) {
		const lineNumber = index + 1;
		const line = raw.trimEnd();
		const trimmed = line.trim();
		if (!trimmed) continue;

		if (/^TITLE:/i.test(trimmed)) {
			name = trimmed.slice(6).trim() || null;
			continue;
		}
		if (/^FCM:/i.test(trimmed)) {
			const value = trimmed.slice(4).trim().toUpperCase();
			if (value === "DROP FRAME") drop = true;
			else if (value === "NON-DROP FRAME" || value === "NON DROP FRAME") drop = false;
			else
				throw new TimelineParseError(
					`Unknown FCM "${trimmed.slice(4).trim()}" (expected DROP FRAME or NON-DROP FRAME).`,
					lineNumber,
				);
			continue;
		}
		if (/^\d+\s/.test(trimmed)) {
			const fields = splitEvent(trimmed, lineNumber);
			events += 1;
			if (events > MAX_TIMELINE_ITEMS) {
				throw new TimelineParseError(`More than ${MAX_TIMELINE_ITEMS} events; split the EDL.`, lineNumber);
			}
			const rate: TimecodeRate = {
				timecodeRate,
				dropFrame: (drop || fields.timecodes.some((tc) => tc.includes(";"))) && timecodeRate % 30 === 0,
			};
			const [srcIn, srcOut, recIn, recOut] = fields.timecodes.map((tc) => frames(tc, rate, lineNumber)) as [
				number,
				number,
				number,
				number,
			];
			const channel = channelInfo(fields.channel);
			if (!channel) {
				throw new TimelineParseError(
					`Unknown channel "${fields.channel}" (expected V, A, A2, AA, B or AA/V).`,
					lineNumber,
				);
			}
			if (srcOut < srcIn || recOut < recIn) {
				throw new TimelineParseError("An event's out timecode is before its in timecode.", lineNumber);
			}

			const reelUpper = fields.reel.toUpperCase();
			const clip: ParsedClip = {
				name: null,
				reel: reelUpper === "AX" ? null : fields.reel,
				filename: null,
				umid: null,
				sourceIn: srcIn,
				sourceOut: srcOut,
				recordIn: recIn,
				recordOut: recOut,
				timecodeRate,
				dropFrame: rate.dropFrame,
				track: channel.video ? channel.track : `${AUDIO_TRACK_PREFIX}${channel.track}`,
			};
			const pending: Pending = {
				event: fields.event,
				clip,
				generator: GENERATOR_REELS.has(reelUpper),
				zeroLength: srcOut === srcIn,
				tail: false,
			};
			const previous = current[current.length - 1];
			const pairsWithPrevious =
				fields.transition !== "C" &&
				previous !== undefined &&
				current.length === 1 &&
				previous.zeroLength &&
				Number(previous.event) === Number(fields.event);
			if (pairsWithPrevious && previous) {
				// The outgoing side of a transition: its source continues for the transition's length.
				previous.clip.sourceOut = previous.clip.sourceIn + fields.transitionFrames;
				previous.clip.recordOut = (previous.clip.recordIn ?? recIn) + fields.transitionFrames;
				previous.zeroLength = fields.transitionFrames === 0;
				previous.tail = true;
				current.push(pending);
			} else {
				flush();
				current = [pending];
			}
			continue;
		}
		// Comments normally start with "*"; some writers drop it ("FROM CLIP NAME: shot1").
		if (trimmed.startsWith("*") || /^(?:FROM|TO|SOURCE) /i.test(trimmed)) {
			const comment = trimmed.replace(/^\*\s*/, "");
			const match =
				/^(FROM CLIP NAME|TO CLIP NAME|SOURCE FILE|FROM CLIP|FROM FILE|TO CLIP|TO FILE)\s*:\s*(.*)$/i.exec(
					comment,
				);
			if (!match || current.length === 0) continue;
			const key = (match[1] ?? "").toUpperCase();
			const value = (match[2] ?? "").trim();
			if (!value) continue;
			const from = current[0];
			const to = current[current.length - 1];
			if (key === "FROM CLIP NAME" && from) from.clip.name = value;
			else if (key === "TO CLIP NAME" && to) to.clip.name = value;
			else if ((key === "FROM CLIP" || key === "FROM FILE") && from) from.clip.filename = basename(value);
			else if ((key === "TO CLIP" || key === "TO FILE") && to) to.clip.filename = basename(value);
			else if (key === "SOURCE FILE") {
				const target = current.find((pending) => pending.clip.filename === null && !pending.generator) ?? to;
				if (target) target.clip.filename = basename(value);
			}
			continue;
		}
		if (/^M2\s/i.test(trimmed)) {
			warnings.push(`Line ${lineNumber}: speed change (M2) ignored; the source range is as listed.`);
			continue;
		}
		if (/^(?:AUD|SPLIT|SWM|>>>|\|)/i.test(trimmed)) continue;
		warnings.push(`Line ${lineNumber}: ignored "${trimmed.slice(0, 60)}".`);
	}
	flush();
	if (events === 0) throw new TimelineParseError("No CMX3600 events found.");

	return {
		name,
		timecodeRate,
		dropFrame: firstDrop && timecodeRate % 30 === 0,
		clips: dedupeAudio(clips),
		warnings,
	};
}
