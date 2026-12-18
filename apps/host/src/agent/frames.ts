/** Two thumbnail workers match the host's two-thread FFmpeg budget without unbounded fan-out. */
export const FRAME_CONCURRENCY = 2;

export async function inspectFrames<T>(
	frames: readonly number[],
	inspect: (frame: number) => Promise<T>,
	signal: AbortSignal,
): Promise<T[]> {
	const unique = [...new Set(frames)];
	const results = new Map<number, T>();
	let next = 0;
	let failed = false;
	const workers = Array.from({ length: Math.min(FRAME_CONCURRENCY, unique.length) }, async () => {
		while (!failed && next < unique.length) {
			try {
				signal.throwIfAborted();
				const frame = unique[next++];
				if (frame === undefined) break;
				results.set(frame, await inspect(frame));
				signal.throwIfAborted();
			} catch (error) {
				failed = true;
				throw error;
			}
		}
	});
	// Drain in-flight work before a repair starts or request resources are released.
	const settled = await Promise.allSettled(workers);
	for (const result of settled) if (result.status === "rejected") throw result.reason;
	signal.throwIfAborted();
	return frames.map((frame) => results.get(frame) as T);
}
