import { useEffect, useRef } from "react";
import type { PlayerStore } from "#/components/molecules/player/player-store.ts";
import { useRecordView } from "#/lib/queries/social.ts";
import type { TimeRange } from "#shared/contract.ts";

/* Seen-by's heartbeat (shared/operations/social.ts, views.record). While
   the video plays it collects the spans actually played and sends them
   about every 10 s, then once more on pause, when the page goes away and
   when the tab hides. A jump in the playhead (a seek, a frame step)
   closes the current span and opens a new one, so skipping ahead never
   counts as watched. The server merges the spans and skips no-op writes.

   It renders nothing and never re-renders: it reads the store from a
   subscription, not a selector. */

const BEAT_MS = 10_000;
/* A step larger than this between two store updates while playing is a seek. */
const JUMP_SECONDS = 1.5;
/* Spans shorter than this aren't worth a write. */
const MIN_SPAN = 0.25;

export function ViewHeartbeat({
	videoId,
	store,
	enabled,
}: {
	videoId: string;
	store: PlayerStore;
	enabled: boolean;
}) {
	const record = useRecordView(videoId);
	const send = useRef(record.mutate);
	send.current = record.mutate;

	useEffect(() => {
		if (!enabled) return;
		let spans: TimeRange[] = [];
		let open: { start: number; last: number } | null = null;
		let lastBeat = Date.now();

		const close = () => {
			if (open && open.last - open.start >= MIN_SPAN) spans.push({ start: open.start, end: open.last });
			open = null;
		};
		const flush = (keepalive = false) => {
			const now = store.get();
			if (open) {
				const end = now.currentTime;
				if (end >= open.last && end - open.last < JUMP_SECONDS) open.last = end;
				close();
				if (!now.paused) open = { start: now.currentTime, last: now.currentTime };
			}
			lastBeat = Date.now();
			if (spans.length === 0) return;
			const watchedRanges = spans;
			spans = [];
			send.current({ beat: { positionSeconds: now.currentTime, watchedRanges }, keepalive });
		};

		let wasPaused = store.get().paused;
		const unsubscribe = store.subscribe(() => {
			const { paused, currentTime } = store.get();
			if (!paused) {
				if (!open) open = { start: currentTime, last: currentTime };
				else if (currentTime < open.last || currentTime - open.last > JUMP_SECONDS) {
					close();
					open = { start: currentTime, last: currentTime };
				} else open.last = currentTime;
				if (Date.now() - lastBeat >= BEAT_MS) flush();
			}
			if (paused && !wasPaused) flush();
			wasPaused = paused;
		});
		const onHide = () => {
			if (document.visibilityState === "hidden") flush(true);
		};
		const onPageHide = () => flush(true);
		document.addEventListener("visibilitychange", onHide);
		window.addEventListener("pagehide", onPageHide);
		return () => {
			unsubscribe();
			document.removeEventListener("visibilitychange", onHide);
			window.removeEventListener("pagehide", onPageHide);
			flush(true);
		};
	}, [enabled, store]);

	return null;
}
