// Concurrency for the conform endpoints' calls to the video provider
// (static MP4 renditions as offline-edit proxies; apps/worker/api/conform.ts).

/** Runs `work` over `items` with at most `limit` in flight; results in input order. */
export async function pool<T, R>(
	items: readonly T[],
	limit: number,
	work: (item: T) => Promise<R>,
): Promise<R[]> {
	const out = new Array<R>(items.length);
	let next = 0;
	const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (next < items.length) {
			const i = next++;
			out[i] = await work(items[i] as T);
		}
	});
	await Promise.all(lanes);
	return out;
}
