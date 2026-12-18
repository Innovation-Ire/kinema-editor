import type { ClipPlacement, MediaDescriptor, SequenceDocument } from "./schema.ts";
import { rangeDuration } from "./time.ts";

export const rate = { numerator: 24, denominator: 1 };
export const media: MediaDescriptor[] = [
	{
		id: "A",
		fingerprint: "hash-a",
		frameRate: rate,
		durationFrames: 2400,
		hasVideo: true,
		hasAudio: true,
		variableFrameRate: false,
		filename: "Camera #1.mov",
		sourceTimecode: "01:00:00:00",
	},
	{
		id: "B",
		fingerprint: "hash-b",
		frameRate: { numerator: 30, denominator: 1 },
		durationFrames: 3000,
		hasVideo: true,
		hasAudio: false,
		variableFrameRate: false,
		filename: "Camera #1.mov",
	},
	{
		id: "music",
		fingerprint: "hash-m",
		frameRate: { numerator: 48000, denominator: 1 },
		durationFrames: 480000,
		hasVideo: false,
		hasAudio: true,
		variableFrameRate: false,
		filename: "Music.wav",
	},
];
export function placement(
	id: string,
	mediaId: string,
	sourceIn: number,
	sourceOut: number,
	timelineStart: number,
	trackId = "V1",
	linkedGroupId: string | null = null,
): ClipPlacement {
	const asset = media.find((m) => m.id === mediaId);
	if (!asset) throw new Error("Missing fixture");
	return {
		id,
		mediaId,
		fingerprint: asset.fingerprint,
		streamIndex: trackId === "A1" ? 1 : 0,
		sourceIn,
		sourceOut,
		timelineStart,
		duration: rangeDuration(sourceIn, sourceOut, asset.frameRate, rate),
		trackId,
		linkedGroupId,
		gainDb: 0,
	};
}
export function fixture(): SequenceDocument {
	return {
		version: 1,
		width: 1920,
		height: 1080,
		frameRate: rate,
		sampleRate: 48000,
		startTimecode: "01:00:00:00",
		dropFrame: false,
		tracks: [
			{ id: "V1", kind: "video", role: "picture" },
			{ id: "A1", kind: "audio", role: "linked" },
			{ id: "A2", kind: "audio", role: "independent" },
		],
		clips: [
			placement("a1", "A", 24, 72, 0, "V1", "sync-a1"),
			placement("a1-audio", "A", 24, 72, 0, "A1", "sync-a1"),
			placement("b", "B", 30, 90, 48),
			placement("a2", "A", 120, 168, 120, "V1", "sync-a2"),
			placement("a2-audio", "A", 120, 168, 120, "A1", "sync-a2"),
			placement("music", "music", 0, 384000, 0, "A2"),
		],
	};
}
