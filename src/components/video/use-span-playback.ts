import { type Dispatch, type SetStateAction, useCallback, useEffect, useState } from "react";
import type { PlayerCommands, PlayerStore, TimeSpan } from "#/components/molecules/player/player-store.ts";
import { useLatest } from "#/lib/use-latest.ts";

/* Spans on the review page (video-page.tsx): selecting one from elsewhere
   (a QC finding, a shot, a deep link) and playing one. The selection itself
   is the page's state; this owns the span being played and the loop
   switch. */
export function useSpanPlayback({
	store,
	commands,
	seek,
	selection,
	setSelection,
}: {
	store: PlayerStore;
	commands: PlayerCommands;
	seek: (seconds: number) => void;
	selection: TimeSpan | null;
	setSelection: Dispatch<SetStateAction<TimeSpan | null>>;
}) {
	/* Playing a span (a span comment clicked, or Play in the selection's
	   popover): playback stops at its end, or loops back to its start. */
	const [spanPlay, setSpanPlay] = useState<TimeSpan | null>(null);
	const [loopSpan, setLoopSpan] = useState(false);

	/* Seek and select a span (a QC finding, a shot); a moment selects nothing. */
	const selectSpan = useCallback(
		(start: number, end: number | null) => {
			commands.pause();
			seek(start);
			setSelection(end !== null && end > start ? [start, end] : null);
		},
		[commands, seek, setSelection],
	);

	/* The span being played: stop at its end (or loop), and let go once the
	   playhead leaves it some other way. Read from the store, not rendered. */
	const loopRef = useLatest(loopSpan);
	useEffect(() => {
		if (!spanPlay) return;
		const [start, end] = spanPlay;
		return store.subscribe(() => {
			const { currentTime, paused: isPaused } = store.get();
			if (currentTime < start - 0.5 || currentTime > end + 0.5) {
				setSpanPlay(null);
				return;
			}
			if (isPaused || currentTime < end) return;
			if (loopRef.current) {
				commands.seek(start);
				return;
			}
			commands.pause();
			commands.seek(end);
			setSpanPlay(null);
		});
	}, [spanPlay, store, commands, loopRef]);
	useEffect(() => {
		if (spanPlay && (!selection || selection[0] !== spanPlay[0] || selection[1] !== spanPlay[1]))
			setSpanPlay(null);
	}, [selection, spanPlay]);

	/* Select a span and play it from its start. */
	const playSpan = useCallback(
		(span: TimeSpan) => {
			setSelection(span);
			seek(span[0]);
			setSpanPlay(span);
			commands.play();
		},
		[seek, commands, setSelection],
	);

	return { loopSpan, setLoopSpan, selectSpan, playSpan };
}
