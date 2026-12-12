// Byte ranges of a time range in an MP4/MOV (ISO BMFF / QuickTime) file,
// from its sample tables, read with a handful of ranged reads (the top-level
// box headers, then the moov box) instead of the whole file.
//
// What it gives: the first and last byte of the media samples (every track:
// video, the interleaved audio and Sony's rtmd metadata) whose times overlap
// [start, end). Those bytes aren't a playable file on their own (the index is
// in moov); tools that range-read over HTTP (ffmpeg -ss … -i <url>) fetch
// moov plus about this span. For intra-frame codecs (XAVC S-I, ProRes; no
// stss box, or every sample a sync sample) every frame is a cut point; for
// long-GOP files the range starts at the keyframe before `start`.
//
// Not handled: fragmented MP4 (moof), and edit lists (elst) are ignored, so
// times are media times; cameras don't write either for their originals.

export type ReadRange = (offset: number, length: number) => Promise<Uint8Array>;

export type Mp4RangeHint = {
	byteRange: { start: number; end: number } | null;
	allIntra: boolean | null;
	tracks: number;
	moovBytes: number;
};

const MAX_TOP_LEVEL_BOXES = 256;
const MAX_MOOV_BYTES = 256 * 1024 * 1024;

type Box = { type: string; start: number; size: number; header: number };

function u32(b: Uint8Array, o: number): number {
	return (((b[o] ?? 0) << 24) | ((b[o + 1] ?? 0) << 16) | ((b[o + 2] ?? 0) << 8) | (b[o + 3] ?? 0)) >>> 0;
}

function u64(b: Uint8Array, o: number): number {
	return u32(b, o) * 2 ** 32 + u32(b, o + 4);
}

function fourcc(b: Uint8Array, o: number): string {
	return String.fromCharCode(b[o] ?? 0, b[o + 1] ?? 0, b[o + 2] ?? 0, b[o + 3] ?? 0);
}

/** Finds moov among the top-level boxes (it may follow a 90 GB mdat). */
export async function findMoov(read: ReadRange, fileSize: number): Promise<Box | null> {
	let offset = 0;
	for (let i = 0; i < MAX_TOP_LEVEL_BOXES && offset + 8 <= fileSize; i++) {
		const head = await read(offset, Math.min(16, fileSize - offset));
		let size = u32(head, 0);
		const type = fourcc(head, 4);
		let header = 8;
		if (size === 1) {
			size = u64(head, 8);
			header = 16;
		} else if (size === 0) {
			size = fileSize - offset;
		}
		if (size < header) return null;
		if (type === "moov") return { type, start: offset, size, header };
		offset += size;
	}
	return null;
}

function children(buf: Uint8Array, start: number, end: number): Box[] {
	const out: Box[] = [];
	let o = start;
	while (o + 8 <= end) {
		let size = u32(buf, o);
		const type = fourcc(buf, o + 4);
		let header = 8;
		if (size === 1) {
			size = u64(buf, o + 8);
			header = 16;
		} else if (size === 0) {
			size = end - o;
		}
		if (size < header || o + size > end) break;
		out.push({ type, start: o, size, header });
		o += size;
	}
	return out;
}

function child(buf: Uint8Array, box: Box, type: string): Box | undefined {
	return children(buf, box.start + box.header, box.start + box.size).find((b) => b.type === type);
}

function path(buf: Uint8Array, box: Box, ...types: string[]): Box | undefined {
	let current: Box | undefined = box;
	for (const type of types) {
		if (!current) return undefined;
		current = child(buf, current, type);
	}
	return current;
}

/** Full-box payload start (after version + flags). */
const body = (box: Box) => box.start + box.header + 4;

type Track = {
	timescale: number;
	handler: string;
	/** stts runs: [count, delta]. */
	stts: [number, number][];
	/** 1-based sync sample numbers; null when every sample is a sync sample. */
	stss: number[] | null;
	sampleSize: number;
	sizes: Uint32Array | null;
	sampleCount: number;
	/** stsc runs: [firstChunk (1-based), samplesPerChunk]. */
	stsc: [number, number][];
	chunkOffsets: number[];
};

function readTrack(buf: Uint8Array, trak: Box): Track | null {
	const mdhd = path(buf, trak, "mdia", "mdhd");
	const hdlr = path(buf, trak, "mdia", "hdlr");
	const stbl = path(buf, trak, "mdia", "minf", "stbl");
	if (!mdhd || !hdlr || !stbl) return null;
	const version = buf[mdhd.start + mdhd.header] ?? 0;
	const timescale = u32(buf, body(mdhd) + (version === 1 ? 16 : 8));
	const handler = fourcc(buf, body(hdlr) + 4);

	const sttsBox = child(buf, stbl, "stts");
	const stszBox = child(buf, stbl, "stsz");
	const stscBox = child(buf, stbl, "stsc");
	const stcoBox = child(buf, stbl, "stco");
	const co64Box = child(buf, stbl, "co64");
	const stssBox = child(buf, stbl, "stss");
	if (!sttsBox || !stszBox || !stscBox || (!stcoBox && !co64Box) || timescale === 0) return null;

	const stts: [number, number][] = [];
	for (let i = 0, n = u32(buf, body(sttsBox)); i < n; i++) {
		const o = body(sttsBox) + 4 + i * 8;
		stts.push([u32(buf, o), u32(buf, o + 4)]);
	}
	const sampleSize = u32(buf, body(stszBox));
	const sampleCount = u32(buf, body(stszBox) + 4);
	let sizes: Uint32Array | null = null;
	if (sampleSize === 0) {
		sizes = new Uint32Array(sampleCount);
		for (let i = 0; i < sampleCount; i++) sizes[i] = u32(buf, body(stszBox) + 8 + i * 4);
	}
	const stsc: [number, number][] = [];
	for (let i = 0, n = u32(buf, body(stscBox)); i < n; i++) {
		const o = body(stscBox) + 4 + i * 12;
		stsc.push([u32(buf, o), u32(buf, o + 4)]);
	}
	const chunkOffsets: number[] = [];
	if (co64Box) {
		for (let i = 0, n = u32(buf, body(co64Box)); i < n; i++)
			chunkOffsets.push(u64(buf, body(co64Box) + 4 + i * 8));
	} else if (stcoBox) {
		for (let i = 0, n = u32(buf, body(stcoBox)); i < n; i++)
			chunkOffsets.push(u32(buf, body(stcoBox) + 4 + i * 4));
	}
	let stss: number[] | null = null;
	if (stssBox) {
		stss = [];
		for (let i = 0, n = u32(buf, body(stssBox)); i < n; i++) stss.push(u32(buf, body(stssBox) + 4 + i * 4));
	}
	return { timescale, handler, stts, stss, sampleSize, sizes, sampleCount, stsc, chunkOffsets };
}

/** Index (0-based) of the sample playing at `ticks` (the last one starting at or before it). */
function sampleAt(track: Track, ticks: number): number {
	let index = 0;
	let time = 0;
	for (const [count, delta] of track.stts) {
		if (delta > 0 && ticks < time + count * delta) return index + Math.floor((ticks - time) / delta);
		index += count;
		time += count * delta;
	}
	return Math.max(0, index - 1);
}

/** First sample (0-based) starting at or after `ticks`; sampleCount when none. */
function sampleFrom(track: Track, ticks: number): number {
	let index = 0;
	let time = 0;
	for (const [count, delta] of track.stts) {
		if (delta > 0 && ticks <= time + (count - 1) * delta) {
			return index + Math.max(0, Math.ceil((ticks - time) / delta));
		}
		index += count;
		time += count * delta;
	}
	return index;
}

const sizeOf = (track: Track, i: number) => (track.sizes ? (track.sizes[i] ?? 0) : track.sampleSize);

/** Byte span [start, end) of samples [first, last) of a track. */
function byteSpan(track: Track, first: number, last: number): { start: number; end: number } | null {
	if (last <= first) return null;
	let start = Number.POSITIVE_INFINITY;
	let end = 0;
	let sample = 0;
	for (let c = 0; c < track.chunkOffsets.length && sample < last; c++) {
		const chunkNumber = c + 1;
		let perChunk = 0;
		for (const [firstChunk, spc] of track.stsc) if (firstChunk <= chunkNumber) perChunk = spc;
		const chunkStart = sample;
		const chunkEnd = sample + perChunk;
		if (chunkEnd > first && chunkStart < last) {
			let offset = track.chunkOffsets[c] ?? 0;
			const from = Math.max(first, chunkStart);
			const to = Math.min(last, chunkEnd);
			if (track.sizes) {
				for (let i = chunkStart; i < from; i++) offset += sizeOf(track, i);
				start = Math.min(start, offset);
				for (let i = from; i < to; i++) offset += sizeOf(track, i);
				end = Math.max(end, offset);
			} else {
				start = Math.min(start, offset + (from - chunkStart) * track.sampleSize);
				end = Math.max(end, offset + (to - chunkStart) * track.sampleSize);
			}
		}
		sample = chunkEnd;
	}
	return Number.isFinite(start) ? { start, end } : null;
}

/** Parses moov bytes and maps [startSeconds, endSeconds) to a byte range. */
export function rangeFromMoov(
	moov: Uint8Array,
	startSeconds: number,
	endSeconds: number,
): Omit<Mp4RangeHint, "moovBytes"> {
	const tracks = children(moov, 8, moov.length)
		.filter((b) => b.type === "trak")
		.map((trak) => readTrack(moov, trak))
		.filter((t): t is Track => t !== null);
	let start = Number.POSITIVE_INFINITY;
	let end = 0;
	let allIntra: boolean | null = null;
	for (const track of tracks) {
		let first = sampleAt(track, Math.floor(startSeconds * track.timescale));
		const last = Math.min(
			track.sampleCount,
			Math.max(first + 1, sampleFrom(track, Math.ceil(endSeconds * track.timescale))),
		);
		if (track.handler === "vide") {
			const intra = track.stss === null || track.stss.length >= track.sampleCount;
			allIntra = allIntra === null ? intra : allIntra && intra;
			if (!intra && track.stss) {
				// Start at the keyframe at or before `first` (stss is 1-based).
				let key = 0;
				for (const s of track.stss) if (s - 1 <= first) key = s - 1;
				first = key;
			}
		}
		const span = byteSpan(track, first, last);
		if (span) {
			start = Math.min(start, span.start);
			end = Math.max(end, span.end);
		}
	}
	return {
		byteRange: Number.isFinite(start) && end > start ? { start, end: end - 1 } : null,
		allIntra,
		tracks: tracks.length,
	};
}

/** Byte-range hint for [startSeconds, endSeconds) of an MP4/MOV, or nulls when it can't be read. */
export async function mp4RangeHint(
	read: ReadRange,
	fileSize: number,
	startSeconds: number,
	endSeconds: number,
): Promise<Mp4RangeHint> {
	const moovBox = await findMoov(read, fileSize);
	if (!moovBox || moovBox.size > MAX_MOOV_BYTES)
		return { byteRange: null, allIntra: null, tracks: 0, moovBytes: 0 };
	const moov = await read(moovBox.start, moovBox.size);
	// Re-base so the moov box starts at 0 with its own header.
	const local = moovBox.header === 8 ? moov : moov.subarray(moovBox.header - 8);
	return { ...rangeFromMoov(local, startSeconds, endSeconds), moovBytes: moovBox.size };
}

/** A ReadRange over the R2 binding. */
export function r2Reader(bucket: R2Bucket, key: string): ReadRange {
	return async (offset, length) => {
		const object = await bucket.get(key, { range: { offset, length } });
		if (!object || !("arrayBuffer" in object)) throw new Error("The original is missing from storage.");
		return new Uint8Array(await object.arrayBuffer());
	};
}
