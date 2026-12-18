import { dirname, join } from "node:path";
import type { SequenceDocument as Timeline } from "../../../../shared/editor/schema.ts";
import { MediaError, type MediaRecord, type Rate } from "../media/contracts.ts";
import { FFMPEG_BASE, INPUT_SECURITY } from "../media/process.ts";

/** Structural contract shared with shared/editor; callers validate with the core validator first. */
export type SequenceDocument = {
	version: number;
	graphics?: Timeline["graphics"];
	width: number;
	height: number;
	frameRate: Rate;
	sampleRate: number;
	startTimecode: string;
	dropFrame: boolean;
	tracks: { id: string; kind: "video" | "audio"; name?: string }[];
	clips: {
		id: string;
		mediaId: string;
		fingerprint: string;
		streamIndex: number;
		sourceIn: number;
		sourceOut: number;
		timelineStart: number;
		duration: number;
		trackId: string;
		linkedGroupId?: string | null;
		gainDb: number;
	}[];
};
export type RenderPlan = {
	args: string[];
	frames: number;
	seconds: number;
	hasAudio: boolean;
	cutFrames: number[];
	sampleCount: number;
};
function integer(value: number, min: number, max: number): boolean {
	return Number.isSafeInteger(value) && value >= min && value <= max;
}
export function rateValue(rate: Rate): number {
	if (!rate || !integer(rate.numerator, 1, 1_000_000) || !integer(rate.denominator, 1, 1_000_000))
		throw new MediaError("invalid_rate", "Invalid rational frame rate.");
	return rate.numerator / rate.denominator;
}
export function convertBoundary(frame: number, source: Rate, destination: Rate): number {
	const numerator = BigInt(frame) * BigInt(source.denominator) * BigInt(destination.numerator);
	const denominator = BigInt(source.numerator) * BigInt(destination.denominator);
	return Number((2n * numerator + denominator) / (2n * denominator));
}
function requiredMedia(media: ReadonlyMap<string, MediaRecord>, id: string): MediaRecord {
	const record = media.get(id);
	if (!record) throw new MediaError("missing_media", "Revision media is missing.");
	return record;
}
export function compileRender(
	document: SequenceDocument,
	media: ReadonlyMap<string, MediaRecord>,
	output: string,
): RenderPlan {
	const fps = rateValue(document.frameRate);
	if (
		fps < 1 ||
		fps > 120 ||
		!integer(document.width, 2, 4096) ||
		!integer(document.height, 2, 2160) ||
		document.width % 2 ||
		document.height % 2 ||
		![44100, 48000, 96000].includes(document.sampleRate)
	)
		throw new MediaError("unsupported_profile", "Unsupported render dimensions, frame rate or sample rate.");
	if (!document.clips.length || document.clips.length > 256 || document.tracks.length > 8)
		throw new MediaError("render_limit", "Render supports 1–256 placements and at most 8 tracks.");
	const trackMap = new Map(document.tracks.map((track) => [track.id, track.kind]));
	if (
		trackMap.size !== document.tracks.length ||
		document.tracks.filter((track) => track.kind === "video").length !== 1 ||
		document.tracks.some((track) => track.kind !== "video" && track.kind !== "audio")
	)
		throw new MediaError("unsupported_tracks", "Exactly one primary picture track is required.");
	const ids = new Set<string>();
	const byTrack = new Map<string, SequenceDocument["clips"]>();
	let frames = 0;
	for (const clip of document.clips) {
		const source = media.get(clip.mediaId);
		const stream = source?.probe.streams.find((s) => s.index === clip.streamIndex);
		const kind = trackMap.get(clip.trackId);
		if (
			ids.has(clip.id) ||
			!source ||
			source.fingerprint !== clip.fingerprint ||
			!stream ||
			kind !== stream.kind
		)
			throw new MediaError("invalid_source", "Placement source, stream, track or identity is invalid.");
		if (
			stream.kind === "video" &&
			stream.rate &&
			rateValue(stream.rate) !== rateValue(source.descriptor.frameRate)
		)
			throw new MediaError("unsupported_stream", "Selected video stream has a different source frame rate.");
		ids.add(clip.id);
		if (source.descriptor.variableFrameRate)
			throw new MediaError(
				"variable_frame_rate",
				"Accurate render and interchange require constant-rate source media.",
			);
		rateValue(source.descriptor.frameRate);
		if (
			!integer(clip.sourceIn, 0, source.descriptor.durationFrames - 1) ||
			!integer(clip.sourceOut, clip.sourceIn + 1, source.descriptor.durationFrames) ||
			!integer(clip.timelineStart, 0, Math.floor(6 * 3600 * fps)) ||
			!integer(clip.duration, 1, Math.floor(6 * 3600 * fps)) ||
			!Number.isFinite(clip.gainDb) ||
			clip.gainDb < -96 ||
			clip.gainDb > 24
		)
			throw new MediaError("invalid_placement", "Placement timing or gain exceeds supported bounds.");
		const expected =
			convertBoundary(clip.sourceOut, source.descriptor.frameRate, document.frameRate) -
			convertBoundary(clip.sourceIn, source.descriptor.frameRate, document.frameRate);
		if (clip.duration !== expected)
			throw new MediaError(
				"timing_mismatch",
				"Timeline duration must derive from converted source boundaries.",
			);
		const clips = byTrack.get(clip.trackId) ?? [];
		clips.push(clip);
		byTrack.set(clip.trackId, clips);
		frames = Math.max(frames, clip.timelineStart + clip.duration);
	}
	for (const clips of byTrack.values()) {
		clips.sort((a, b) => a.timelineStart - b.timelineStart);
		for (let i = 1; i < clips.length; i++) {
			const current = clips[i],
				previous = clips[i - 1];
			if (current && previous && current.timelineStart < previous.timelineStart + previous.duration)
				throw new MediaError("overlap", "Track placements overlap.");
		}
	}
	const seconds = (frames * document.frameRate.denominator) / document.frameRate.numerator;
	if (seconds > 6 * 3600) throw new MediaError("render_limit", "Sequence exceeds six hours.");
	const rate = `${document.frameRate.numerator}/${document.frameRate.denominator}`;
	const args = [...FFMPEG_BASE];
	const inputs = new Map<string, number>();
	for (const clip of document.clips)
		if (!inputs.has(clip.mediaId)) {
			inputs.set(clip.mediaId, inputs.size);
			args.push(...INPUT_SECURITY, "-i", requiredMedia(media, clip.mediaId).path);
		}
	const filters: string[] = [];
	const videoParts: string[] = [];
	const audioParts: string[] = [];
	let serial = 0;
	const black = (duration: number) => {
		if (!duration) return;
		const label = `v${serial++}`;
		filters.push(
			`color=c=black:s=${document.width}x${document.height}:r=${rate},trim=end_frame=${duration},setpts=PTS-STARTPTS,format=yuv420p[${label}]`,
		);
		videoParts.push(`[${label}]`);
	};
	const picture = document.clips
		.filter((c) => trackMap.get(c.trackId) === "video")
		.sort((a, b) => a.timelineStart - b.timelineStart);
	let cursor = 0;
	const cuts = new Set<number>();
	for (const clip of picture) {
		black(clip.timelineStart - cursor);
		const label = `v${serial++}`;
		filters.push(
			`[${inputs.get(clip.mediaId)}:${clip.streamIndex}]trim=start_frame=${clip.sourceIn}:end_frame=${clip.sourceOut},setpts=PTS-STARTPTS,fps=${rate},scale=${document.width}:${document.height}:force_original_aspect_ratio=decrease,pad=${document.width}:${document.height}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p,tpad=stop_mode=clone:stop_duration=1,trim=end_frame=${clip.duration},setpts=PTS-STARTPTS[${label}]`,
		);
		videoParts.push(`[${label}]`);
		cuts.add(clip.timelineStart);
		cuts.add(clip.timelineStart + clip.duration);
		cursor = clip.timelineStart + clip.duration;
	}
	black(frames - cursor);
	filters.push(
		`${videoParts.join("")}concat=n=${videoParts.length}:v=1:a=0,fps=${rate},trim=end_frame=${frames}[video]`,
	);
	let outputVideo = "[video]";
	for (const [index, layer] of (document.graphics ?? []).entries()) {
		const { startFrame, endFrame, motion } = layer;
		if (!integer(startFrame, 0, frames - 1) || !integer(endFrame, startFrame + 1, frames))
			throw new MediaError("invalid_graphic", "Invalid graphic timing.");
		const duration = endFrame - startFrame;
		const fade = Math.min(Math.round(fps * 0.25), Math.floor(duration / 3));
		const animate = (motion === "fade" || motion === "rise" || motion === "slide") && fade > 0;
		let transition = animate
			? `,fade=t=in:s=0:n=${fade}:alpha=1,fade=t=out:s=${duration - fade}:n=${fade}:alpha=1`
			: "";
		if (motion === "drift" && duration > 1) {
			const inset = `0.04*in/${duration - 1}`;
			const left = `W*${inset}`,
				right = `W-${left}`,
				top = `H*${inset}`,
				bottom = `H-${top}`;
			transition = `,perspective=${left}:${top}:${right}:${top}:${left}:${bottom}:${right}:${bottom}:eval=frame`;
		}
		if (motion === "orbit" && duration > 1) transition = `,rotate=PI/2*n/${duration - 1}:fillcolor=black@0`;
		if (motion === "reveal" && duration > 1) {
			const wipe = Math.min(Math.ceil(fps * 0.8), Math.floor(duration / 2));
			transition = `,split[art${index}][mask${index}];[mask${index}]alphaextract,geq=lum='lum(X,Y)*clip((W*1.005*(1-(1-N/${wipe})^2)-X)/(0.005*W),0,1)':enable='lt(n,${wipe})'[wipe${index}];[art${index}][wipe${index}]alphamerge`;
		}
		const offset = animate ? `max(0,1-(n-1-${startFrame})/${fade})^2` : "0";
		args.push(
			...INPUT_SECURITY,
			...(layer.program ? ["-start_number", "0"] : ["-loop", "1"]),
			"-framerate",
			rate,
			"-i",
			join(dirname(output), "graphics", `${index}-${layer.program ? "%d" : "0"}.png`),
		);
		filters.push(
			`[${inputs.size + index}:v]trim=end_frame=${duration},format=rgba${transition},setpts=PTS-STARTPTS+${startFrame}[layer${index}]`,
		);
		const next = `[composite${index}]`;
		filters.push(
			`${outputVideo}[layer${index}]overlay=x='${motion === "slide" ? `-W*0.05*${offset}` : "0"}':y='${motion === "rise" ? `H*0.05*${offset}` : "0"}':eof_action=pass:enable='between(n,${startFrame},${endFrame - 1})'${next}`,
		);
		outputVideo = next;
	}
	const sampleCount = convertBoundary(frames, document.frameRate, {
		numerator: document.sampleRate,
		denominator: 1,
	});
	for (const clip of document.clips.filter((c) => trackMap.get(c.trackId) === "audio")) {
		const record = requiredMedia(media, clip.mediaId);
		const sourceRate = rateValue(record.descriptor.frameRate);
		const origin =
			record.probe.streams.find((stream) => stream.kind === "video")?.startTime ??
			record.probe.streams.find((stream) => stream.index === clip.streamIndex)?.startTime ??
			0;
		if (!Number.isFinite(origin))
			throw new MediaError("invalid_timestamps", "Source timestamps are invalid.");
		const label = `a${serial++}`;
		const startSample = convertBoundary(clip.timelineStart, document.frameRate, {
			numerator: document.sampleRate,
			denominator: 1,
		});
		const endSample = convertBoundary(clip.timelineStart + clip.duration, document.frameRate, {
			numerator: document.sampleRate,
			denominator: 1,
		});
		filters.push(
			`[${inputs.get(clip.mediaId)}:${clip.streamIndex}]asetpts=PTS-(${origin.toFixed(12)})/TB,aresample=${document.sampleRate}:async=1:first_pts=0,atrim=start=${(clip.sourceIn / sourceRate).toFixed(12)}:end=${(clip.sourceOut / sourceRate).toFixed(12)},asetpts=PTS-STARTPTS,aresample=${document.sampleRate},aformat=channel_layouts=stereo,volume=${clip.gainDb}dB,apad,atrim=end_sample=${endSample - startSample},adelay=${startSample}S:all=1[${label}]`,
		);
		audioParts.push(`[${label}]`);
	}
	if (audioParts.length)
		filters.push(
			`${audioParts.join("")}amix=inputs=${audioParts.length}:duration=longest:normalize=0,apad,atrim=end_sample=${sampleCount}[audio]`,
		);
	args.push("-filter_complex", filters.join(";"), "-map", outputVideo);
	if (audioParts.length)
		args.push(
			"-map",
			"[audio]",
			"-c:a",
			"aac",
			"-b:a",
			"192k",
			"-ar",
			String(document.sampleRate),
			"-ac",
			"2",
		);
	else args.push("-an");
	args.push(
		"-c:v",
		"libx264",
		"-preset",
		"veryfast",
		"-crf",
		"18",
		"-pix_fmt",
		"yuv420p",
		"-threads",
		"2",
		"-r",
		rate,
		"-video_track_timescale",
		String(document.frameRate.numerator),
		"-map_metadata",
		"-1",
		"-movflags",
		"+faststart",
		"-progress",
		"pipe:1",
		"-nostats",
		output,
	);
	if (args.join(" ").length > 120_000)
		throw new MediaError("render_limit", "Compiled filter graph exceeds the command limit.");
	return {
		args,
		frames,
		seconds,
		hasAudio: audioParts.length > 0,
		sampleCount,
		cutFrames: [
			...new Set([...cuts].flatMap((cut) => [cut - 1, cut]).filter((frame) => frame >= 0 && frame < frames)),
		].sort((a, b) => a - b),
	};
}
