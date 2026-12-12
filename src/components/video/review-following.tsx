import { memo, useLayoutEffect, useMemo, useRef } from "react";
import { type PlayerStore, usePlayerSelector } from "#/components/molecules/player/player-store.ts";
import { TimelineScrubber } from "#/components/molecules/player/timeline-scrubber.tsx";
import { CommentList } from "#/components/molecules/review/comments-panel.tsx";
import { dedupeViewers, PresenceStack } from "#/components/molecules/review/presence-stack.tsx";
import { useVideoRoom } from "#/lib/realtime/use-video-room.ts";
import type { CommentThread } from "./threads.ts";

/* The review page's leaves that follow the playhead (video-page.tsx): the
   room's presence stack, the comment list and the timeline. Each subscribes
   to a coarse slice of the player store itself, so playback re-renders the
   leaf, never the page. threadAt is the one rule for which thread the
   playhead is on; the page's keys read it too. */

/* While playing, a point comment stays selected this long after its frame. */
const FOLLOW_HOLD_SECONDS = 2;

/** The thread at `seconds`: inside its range, or just after its frame. */
export function threadAt(threads: readonly CommentThread[], seconds: number, frame: number) {
	let found: string | null = null;
	for (const { comment } of threads) {
		if (comment.timestampSeconds > seconds + frame / 2) break;
		const range = comment.range && comment.range.end > comment.range.start ? comment.range : null;
		const end = range ? range.end : comment.timestampSeconds + FOLLOW_HOLD_SECONDS;
		if (seconds <= end) found = comment.id;
	}
	return found;
}

/* Presence lives in its own leaf: it reads the playhead at half-second
   steps and draws the header's stack, so the room hears where you are and
   who else is here without the page re-rendering. On phones it joins the
   room and draws nothing. */
export function RoomPresence({
	videoId,
	store,
	selfId,
	frameRate,
	withHours,
	onSeek,
	hidden = false,
}: {
	videoId: string;
	store: PlayerStore;
	selfId: string | undefined;
	frameRate: number | null;
	withHours: boolean;
	onSeek: (seconds: number) => void;
	hidden?: boolean;
}) {
	const playheadSeconds = usePlayerSelector(store, (state) => Math.round(state.currentTime * 2) / 2);
	const isPlaying = usePlayerSelector(store, (state) => !state.paused);
	const room = useVideoRoom(videoId, { playheadSeconds, isPlaying });
	const others = useMemo(() => dedupeViewers(room.viewers, selfId), [room.viewers, selfId]);
	if (hidden) return null;
	return <PresenceStack viewers={others} frameRate={frameRate} withHours={withHours} onSeek={onSeek} />;
}

/** The thread to highlight: the one clicked, else the one at the playhead (a leaf's subscription). */
function useSelectedThread(
	store: PlayerStore,
	threads: readonly CommentThread[],
	frame: number,
	clickedId: string | null,
) {
	const atPlayhead = usePlayerSelector(store, (state) =>
		clickedId === null ? threadAt(threads, state.currentTime, frame) : null,
	);
	return clickedId ?? atPlayhead;
}

/* The comment list as a leaf: it follows the playhead's thread itself, so
   playback re-renders this list (when the thread changes), never the page. */
export const FollowingCommentList = memo(function FollowingCommentList({
	store,
	timeOrdered,
	frame,
	clickedId,
	...props
}: Omit<Parameters<typeof CommentList>[0], "selectedId" | "followSelected"> & {
	store: PlayerStore;
	timeOrdered: readonly CommentThread[];
	frame: number;
	clickedId: string | null;
}) {
	const selectedId = useSelectedThread(store, timeOrdered, frame, clickedId);
	const playing = usePlayerSelector(store, (state) => !state.paused);
	return (
		<CommentList
			{...props}
			selectedId={selectedId}
			followSelected={clickedId === null}
			paintSelection={clickedId === null && playing}
		/>
	);
});

/* The timeline as a leaf, for the same reason: its selected marker follows
   the playhead. While the video plays, that thread changes many times a
   second on a busy cut, so the marker it is on is painted straight into
   the DOM (data-following, styled like the selection) and the strip
   doesn't re-render; paused or clicked, it's the real selection. */
export const FollowingTimeline = memo(function FollowingTimeline({
	timeOrdered,
	frame,
	clickedId,
	...props
}: Omit<Parameters<typeof TimelineScrubber>[0], "selectedMarkerId"> & {
	timeOrdered: readonly CommentThread[];
	frame: number;
	clickedId: string | null;
}) {
	const { store } = props;
	const following = usePlayerSelector(store, (state) => !state.paused) && clickedId === null;
	const selectedMarkerId = usePlayerSelector(store, (state) =>
		clickedId !== null ? clickedId : following ? null : threadAt(timeOrdered, state.currentTime, frame),
	);
	const boxRef = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		const box = boxRef.current;
		if (!following || !box) return;
		let shown: string | null | undefined;
		let painted: Element[] = [];
		const paint = () => {
			const id = threadAt(timeOrdered, store.get().currentTime, frame);
			if (id === shown) return;
			shown = id;
			for (const element of painted) element.removeAttribute("data-following");
			painted = id
				? [
						...box.querySelectorAll(
							`[data-marker-ids~="${CSS.escape(id)}"], [data-range-id="${CSS.escape(id)}"]`,
						),
					]
				: [];
			for (const element of painted) element.setAttribute("data-following", "");
		};
		paint();
		const unsubscribe = store.subscribe(paint);
		return () => {
			unsubscribe();
			for (const element of painted) element.removeAttribute("data-following");
		};
	}, [following, store, timeOrdered, frame]);
	return (
		<div ref={boxRef} className="contents">
			<TimelineScrubber {...props} selectedMarkerId={selectedMarkerId} />
		</div>
	);
});
