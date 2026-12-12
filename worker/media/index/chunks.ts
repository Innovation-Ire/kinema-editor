// Transcript cues -> ~30-second chunks for spoken search. Pure.
import type { TranscriptCue } from "#shared/contract.ts";

export const CHUNK_SECONDS = 30;
/** Characters per chunk; a fast talker's 30 s is ~500. Keeps every chunk well inside the model's window. */
const MAX_CHUNK_CHARS = 2000;

export type TranscriptChunk = { start: number; end: number; text: string };

/**
 * Consecutive cues grouped until a chunk spans 30 s (from its first cue's
 * start to its last cue's end) or would exceed 2000 characters; a cue that
 * starts 30 s or more after the chunk did (after a silence) opens a new one.
 * A cue never splits; empty cues are skipped.
 */
export function chunkTranscript(cues: readonly TranscriptCue[]): TranscriptChunk[] {
	const chunks: TranscriptChunk[] = [];
	let current: TranscriptChunk | null = null;
	for (const cue of cues) {
		const text = cue.text.trim();
		if (!text) continue;
		if (
			current &&
			(current.text.length + text.length + 1 > MAX_CHUNK_CHARS || cue.start - current.start >= CHUNK_SECONDS)
		) {
			chunks.push(current);
			current = null;
		}
		if (!current) {
			current = { start: cue.start, end: cue.end, text };
		} else {
			current.text = `${current.text} ${text}`;
			current.end = Math.max(current.end, cue.end);
		}
		if (current.end - current.start >= CHUNK_SECONDS) {
			chunks.push(current);
			current = null;
		}
	}
	if (current) chunks.push(current);
	return chunks;
}
