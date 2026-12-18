export function createMaintenance(
	work: () => Promise<unknown>,
	onError: (error: unknown) => void,
	intervalMs = 60_000,
) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let pending: Promise<void> | undefined;
	let stopped = true;
	const tick = () => {
		pending = Promise.resolve()
			.then(work)
			.then(() => {}, onError)
			.finally(() => {
				if (!stopped) {
					timer = setTimeout(tick, intervalMs);
					timer.unref();
				}
			});
	};
	return {
		start() {
			if (!stopped) throw new Error("Maintenance already started");
			stopped = false;
			tick();
		},
		async stop() {
			stopped = true;
			clearTimeout(timer);
			await pending;
		},
	};
}
