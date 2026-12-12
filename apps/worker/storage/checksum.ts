// Re-hashing a stored object with SHA-256.
//
// Objects up to SINGLE_PASS_MAX_BYTES stream once through Workers'
// crypto.DigestStream (native: about 3 GB/s of CPU in workerd, measured
// 2026-12-10), so the read from R2 is the bottleneck. DigestStream's state
// can't be saved, so larger objects (a 90 GB original takes longer to read
// than one queue invocation may run) are hashed in SEGMENT_BYTES ranges by
// the checkpointable JS implementation in ./sha256.ts (about 250 MB/s),
// saving the state after each segment and resuming in the next message.
import { bytesToHex, Sha256, type Sha256State } from "./sha256.ts";

export const GiB = 1024 ** 3;
export const SINGLE_PASS_MAX_BYTES = 16 * GiB;
export const SEGMENT_BYTES = 2 * GiB;
/** How often (bytes) a single pass reports progress. */
export const PROGRESS_EVERY_BYTES = GiB;

/**
 * Hex SHA-256 of a stream via DigestStream. `onProgress` is called with the
 * bytes hashed so far every PROGRESS_EVERY_BYTES (awaited; keep it cheap).
 */
export async function digestStream(
	body: ReadableStream<Uint8Array>,
	onProgress?: (bytes: number) => Promise<void>,
	progressEvery = PROGRESS_EVERY_BYTES,
): Promise<{ sha256: string; bytes: number }> {
	const digest = new crypto.DigestStream("SHA-256");
	let bytes = 0;
	let nextReport = progressEvery;
	const counter = new TransformStream<Uint8Array, Uint8Array>({
		async transform(chunk, controller) {
			bytes += chunk.byteLength;
			controller.enqueue(chunk);
			if (onProgress && bytes >= nextReport) {
				nextReport = bytes + progressEvery;
				await onProgress(bytes);
			}
		},
	});
	await body.pipeThrough(counter).pipeTo(digest);
	return { sha256: bytesToHex(new Uint8Array(await digest.digest)), bytes };
}

/** Checkpoint of a segmented hash, kept in storage_jobs.state. */
export type SegmentedHashState = { offset: number; sha: Sha256State | null };

/** Feeds a stream into a checkpointable hasher; returns the bytes read. */
export async function hashInto(hasher: Sha256, body: ReadableStream<Uint8Array>): Promise<number> {
	const reader = body.getReader();
	let bytes = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return bytes;
		hasher.update(value);
		bytes += value.byteLength;
	}
}

/**
 * Hashes the next segment of `key` (bytes [offset, offset + segment) of
 * `size`). Returns the new checkpoint, and the hex digest once the whole
 * object is hashed.
 */
export async function hashNextSegment(
	bucket: R2Bucket,
	key: string,
	size: number,
	state: SegmentedHashState,
	segmentBytes = SEGMENT_BYTES,
): Promise<{ state: SegmentedHashState; sha256: string | null }> {
	const hasher = new Sha256(state.sha ?? undefined);
	const length = Math.min(segmentBytes, size - state.offset);
	if (length > 0) {
		const object = await bucket.get(key, { range: { offset: state.offset, length } });
		if (!object || !("body" in object)) throw new Error("The object disappeared while it was being hashed.");
		const read = await hashInto(hasher, object.body);
		if (read !== length) throw new Error(`Expected ${length} bytes from storage, got ${read}.`);
	}
	const offset = state.offset + length;
	if (offset >= size) return { state: { offset, sha: null }, sha256: hasher.digestHex() };
	return { state: { offset, sha: hasher.save() }, sha256: null };
}
