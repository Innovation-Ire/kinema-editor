// Post-processing shared by the timeline readers.

import type { ParsedClip } from "./types.ts";

/** Prefix the readers put on an audio clip's track while reading, so audio can be told apart. */
export const AUDIO_TRACK_PREFIX = "audio:";

const sourceKey = (clip: ParsedClip) =>
	[clip.reel ?? "", clip.filename ?? clip.name ?? "", clip.sourceIn, clip.sourceOut].join("|").toLowerCase();

/**
 * Drops audio clips that repeat a video clip's (or an earlier audio clip's)
 * source range, keyed by reel / file name + range, and strips the audio
 * prefix from the tracks of those kept.
 */
export function dedupeAudio(clips: readonly ParsedClip[]): ParsedClip[] {
	const seen = new Set(clips.filter((clip) => !clip.track?.startsWith(AUDIO_TRACK_PREFIX)).map(sourceKey));
	const out: ParsedClip[] = [];
	for (const clip of clips) {
		if (!clip.track?.startsWith(AUDIO_TRACK_PREFIX)) {
			out.push(clip);
			continue;
		}
		const key = sourceKey(clip);
		if (seen.has(key)) continue;
		seen.add(key);
		out.push({ ...clip, track: clip.track.slice(AUDIO_TRACK_PREFIX.length) });
	}
	return out;
}
