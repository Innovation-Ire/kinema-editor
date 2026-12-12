/* Runs `run` once the first page has settled: the document loaded, the
   app's own requests answered (`busy`, e.g. queries in flight), every
   picture on the page in, and then the main thread idle. For work the first
   page doesn't need (chunks for what comes next). Waiting for all of that,
   not just `load`, matters on a slow connection: `load` comes before the
   page's data and thumbnails, and a prefetch then would hold them up. Gives
   up waiting after 15 s and runs anyway. Returns a cancel. */
export function afterLoad(run: () => void, busy: () => boolean = () => false): () => void {
	const POLL_MS = 300;
	const GIVE_UP_MS = 15_000;
	const started = performance.now();
	let cancelled = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let idleHandle: number | undefined;
	const picturesLoading = () => Array.from(document.images).some((image) => !image.complete);
	const check = () => {
		if (cancelled) return;
		const waiting = document.readyState !== "complete" || busy() || picturesLoading();
		if (waiting && performance.now() - started < GIVE_UP_MS) {
			timer = setTimeout(check, POLL_MS);
			return;
		}
		if ("requestIdleCallback" in window) idleHandle = requestIdleCallback(run, { timeout: 3000 });
		else timer = setTimeout(run, 0);
	};
	check();
	return () => {
		cancelled = true;
		clearTimeout(timer);
		if (idleHandle !== undefined) cancelIdleCallback(idleHandle);
	};
}
