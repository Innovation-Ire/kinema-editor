import type { MediaCollection, RationalRate, SequenceDocument } from "./schema.ts";
import { validateSequence } from "./sequence.ts";
import { timecodeFrames } from "./time.ts";

export type OriginalAvailability = {
	mediaId: string;
	fingerprint: string;
	status: "verified" | "missing" | "changed" | "ambiguous";
	sizeBytes: number;
	downloadAllowed: boolean;
	reel?: string;
};
export type ExportOptions = { name: string; portable: boolean; omitAudioGain?: boolean };
export type ExportIssue = { code: string; message: string; blocking: boolean; mediaId?: string };
export type ManifestEntry = {
	mediaId: string;
	fingerprint: string;
	originalName: string;
	packagePath: string;
	sizeBytes: number;
	frameRate: RationalRate;
	sourceTimecode: string | null;
	reel: string | null;
	fullOriginal: true;
};
export type ExportPreflight = {
	ready: boolean;
	issues: ExportIssue[];
	totalBytes: number;
	manifest: ManifestEntry[];
};

/** Paths are package-relative; asset identity, not camera filename, prevents collisions. */
function packagePath(id: string, filename: string): string {
	const identity = Array.from(new TextEncoder().encode(id), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	const basename = filename.split(/[\\/]/).pop() ?? "original";
	const safe =
		basename
			.replace(/[^a-zA-Z0-9._ -]/g, "_")
			.replace(/^\.+/, "_")
			.slice(-180) || "original";
	const directories = identity.match(/.{1,120}/g)?.join("/");
	return `media/${directories}/original/${safe}`;
}

/** The host supplies current verified file state and rechecks it before copying/publishing. */
export function preflightExport(
	document: SequenceDocument,
	media: MediaCollection,
	originals: readonly OriginalAvailability[],
	options: ExportOptions,
): ExportPreflight {
	const issues: ExportIssue[] = [];
	const manifest: ManifestEntry[] = [];
	try {
		validateSequence(document, media);
	} catch (error) {
		return {
			ready: false,
			issues: [{ code: "invalid-sequence", message: String(error), blocking: true }],
			totalBytes: 0,
			manifest,
		};
	}
	const referenced = new Set(document.clips.map((c) => c.mediaId));
	let totalBytes = 0;
	for (const id of referenced) {
		const asset = media.find((m) => m.id === id);
		const candidates = originals.filter((o) => o.mediaId === id);
		const original = candidates[0];
		if (!asset) continue;
		if (
			candidates.length !== 1 ||
			!original ||
			original.status !== "verified" ||
			original.fingerprint !== asset.fingerprint
		) {
			issues.push({
				code: "original-unverified",
				message: `Missing, changed or ambiguous original: ${id}`,
				blocking: true,
				mediaId: id,
			});
			continue;
		}
		if (!Number.isSafeInteger(original.sizeBytes) || original.sizeBytes < 0) {
			issues.push({
				code: "invalid-size",
				message: `Invalid original byte count: ${id}`,
				blocking: true,
				mediaId: id,
			});
			continue;
		}
		if (options.portable && !original.downloadAllowed)
			issues.push({
				code: "download-forbidden",
				message: `Original download is not permitted: ${id}`,
				blocking: true,
				mediaId: id,
			});
		if (asset.variableFrameRate)
			issues.push({
				code: "variable-frame-rate",
				message: `Accurate interchange requires a verified timestamp mapping: ${id}`,
				blocking: true,
				mediaId: id,
			});
		totalBytes += original.sizeBytes;
		manifest.push({
			mediaId: id,
			fingerprint: asset.fingerprint,
			originalName: asset.filename,
			packagePath: packagePath(id, asset.filename),
			sizeBytes: original.sizeBytes,
			frameRate: { ...asset.frameRate },
			sourceTimecode: asset.sourceTimecode ?? null,
			reel: original.reel ?? null,
			fullOriginal: true,
		});
	}
	if (!Number.isSafeInteger(totalBytes))
		issues.push({
			code: "size-overflow",
			message: "Package byte count exceeds safe integer range",
			blocking: true,
		});
	for (const clip of document.clips) {
		const asset = media.find((m) => m.id === clip.mediaId);
		if (!asset) continue;
		// OTIO has no portable frame-hold policy for rounded mixed-rate boundaries.
		const sourceLength =
			BigInt(clip.sourceOut - clip.sourceIn) *
			BigInt(asset.frameRate.denominator) *
			BigInt(document.frameRate.numerator);
		const timelineLength =
			BigInt(clip.duration) * BigInt(document.frameRate.denominator) * BigInt(asset.frameRate.numerator);
		if (sourceLength !== timelineLength)
			issues.push({
				code: "inexact-timing",
				message: `Mixed-rate boundary on ${clip.id} cannot preserve both source and timeline duration exactly`,
				blocking: true,
				mediaId: clip.mediaId,
			});
		if (clip.gainDb !== 0)
			issues.push({
				code: "audio-gain",
				message: `Portable OTIO gain is not supported for ${clip.id}; explicitly choose to omit it`,
				blocking: !options.omitAudioGain,
			});
	}
	if (options.portable)
		issues.push({
			code: "full-originals",
			message: "Portable export includes full originals and unused footage, not just selected ranges",
			blocking: false,
		});
	return { ready: issues.every((i) => !i.blocking), issues, totalBytes, manifest };
}
const time = (value: number, rate: RationalRate) => ({
	OTIO_SCHEMA: "RationalTime.1",
	value,
	rate: rate.numerator / rate.denominator,
});
const range = (start: number, duration: number, rate: RationalRate) => ({
	OTIO_SCHEMA: "TimeRange.1",
	start_time: time(start, rate),
	duration: time(duration, rate),
});
const defaults = () => ({ effects: [], markers: [], enabled: true, color: null });

/** Emit a timeline and copy manifest, not filesystem operations or an unverified OTIOZ archive. */
export function writeOtio(
	document: SequenceDocument,
	media: MediaCollection,
	originals: readonly OriginalAvailability[],
	options: ExportOptions,
): { timeline: Record<string, unknown>; manifest: ManifestEntry[]; preflight: ExportPreflight } {
	const preflight = preflightExport(document, media, originals, options);
	if (!preflight.ready)
		throw new Error(
			preflight.issues
				.filter((i) => i.blocking)
				.map((i) => i.message)
				.join("; "),
		);
	const doc = validateSequence(document, media);
	const length = Math.max(0, ...doc.clips.map((c) => c.timelineStart + c.duration));
	const tracks = doc.tracks.map((track) => {
		const children: Record<string, unknown>[] = [];
		let cursor = 0;
		const gap = (duration: number) => ({
			OTIO_SCHEMA: "Gap.1",
			name: "Gap",
			metadata: {},
			...defaults(),
			source_range: range(0, duration, doc.frameRate),
		});
		for (const clip of doc.clips
			.filter((c) => c.trackId === track.id)
			.sort((a, b) => a.timelineStart - b.timelineStart)) {
			const asset = media.find((m) => m.id === clip.mediaId);
			const entry = preflight.manifest.find((m) => m.mediaId === clip.mediaId);
			if (!asset || !entry) throw new Error("Export preflight lost an original");
			if (clip.timelineStart > cursor) children.push(gap(clip.timelineStart - cursor));
			const sourceStart = asset.sourceTimecode ? timecodeFrames(asset.sourceTimecode, asset.frameRate) : 0;
			children.push({
				OTIO_SCHEMA: "Clip.2",
				name: asset.filename,
				...defaults(),
				metadata: {
					kinema: {
						occurrenceId: clip.id,
						mediaId: clip.mediaId,
						fingerprint: clip.fingerprint,
						streamIndex: clip.streamIndex,
						linkedGroupId: clip.linkedGroupId,
						timelineStart: clip.timelineStart,
						duration: clip.duration,
						sourceIn: clip.sourceIn,
						sourceOut: clip.sourceOut,
						frameRate: asset.frameRate,
						gainDb: clip.gainDb,
						gainOmitted: clip.gainDb !== 0,
						sourceTimecode: asset.sourceTimecode ?? null,
					},
				},
				source_range: range(sourceStart + clip.sourceIn, clip.sourceOut - clip.sourceIn, asset.frameRate),
				active_media_reference_key: "DEFAULT_MEDIA",
				media_references: {
					DEFAULT_MEDIA: {
						OTIO_SCHEMA: "ExternalReference.1",
						name: asset.filename,
						metadata: {
							kinema: {
								fingerprint: clip.fingerprint,
								reel: entry.reel,
								frameRate: asset.frameRate,
								sourceTimecode: asset.sourceTimecode ?? null,
							},
						},
						available_range: range(sourceStart, asset.durationFrames, asset.frameRate),
						available_image_bounds: null,
						target_url: entry.packagePath.split("/").map(encodeURIComponent).join("/"),
					},
				},
			});
			cursor = clip.timelineStart + clip.duration;
		}
		if (cursor < length) children.push(gap(length - cursor));
		return {
			OTIO_SCHEMA: "Track.1",
			name: track.id,
			kind: track.kind === "video" ? "Video" : "Audio",
			metadata: { kinema: { role: track.role } },
			...defaults(),
			source_range: null,
			children,
		};
	});
	return {
		timeline: {
			OTIO_SCHEMA: "Timeline.1",
			name: options.name,
			metadata: {
				kinema: {
					frameRate: doc.frameRate,
					dropFrame: doc.dropFrame,
					sampleRate: doc.sampleRate,
					width: doc.width,
					height: doc.height,
					...(doc.graphics?.length ? { graphics: doc.graphics } : {}),
				},
			},
			global_start_time: time(timecodeFrames(doc.startTimecode, doc.frameRate, doc.dropFrame), doc.frameRate),
			tracks: {
				OTIO_SCHEMA: "Stack.1",
				name: "tracks",
				metadata: {},
				...defaults(),
				source_range: null,
				children: tracks,
			},
		},
		manifest: preflight.manifest,
		preflight,
	};
}
