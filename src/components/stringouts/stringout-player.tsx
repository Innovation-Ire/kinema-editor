import { useQueries, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { PlayerControlBar } from "#/components/molecules/player/player-control-bar.tsx";
import { PlayerStage, useFullscreen } from "#/components/molecules/player/player-stage.tsx";
import {
	createPlayerCommands,
	type PlayerCommands,
	type PlayerElement,
	seekPlayer,
	type TimeSpan,
	usePlayerSelector,
	usePlayerStore,
} from "#/components/molecules/player/player-store.ts";
import { PlayerSurface } from "#/components/molecules/player/player-surface.tsx";
import { TimelineScrubber } from "#/components/molecules/player/timeline-scrubber.tsx";
import { transportShortcuts } from "#/components/molecules/player/transport-shortcuts.ts";
import { playbackQueryOptions } from "#/lib/queries/playback.ts";
import { useWhoAmI } from "#/lib/queries/whoami.ts";
import { type Shortcut, useShortcuts } from "#/lib/shortcuts.ts";
import { useMobileViewport } from "#/lib/use-mobile-viewport.ts";
import { cn } from "#/lib/utils.ts";
import { QUERY_KEYS } from "#shared/contract.ts";
import type { StringoutItem } from "#shared/schemas/selects.ts";

/* The stringout's play-through (feature-surfaces.md, “Selects and
   stringouts”): the video page's player molecules (PlayerStage,
   PlayerSurface, TimelineScrubber, PlayerControlBar) on one clock that
   runs across every range in order.

   Two stores: `local` is the element's own (PlayerSurface writes it, in
   the current video's seconds); `global` is what the timeline and the
   control bar read, in seconds into the whole stringout (0…total). Every
   local change is mapped onto the global clock; at a range's out point
   playback moves on to the next range (seeking in place on the same
   video, or mounting the next video's stream and seeking there). Range
   boundaries are the timeline's shot ticks.

   Keys match the video page's player keys, plus P and N for the previous
   and next range. */

/* A range ends this close to its out point (rAF reads land between frames). */
const SEGMENT_EPSILON = 0.04;
/* Selects carry no frame rate; seconds-and-frames at 24 reads as an edit. */
const CLOCK_RATE = 24;

type Place = { index: number; offset: number };
/* A seek waiting for the next stream's metadata, in that video's seconds. */
type PendingSeek = { time: number; play: boolean };

function placeAt(items: readonly StringoutItem[], starts: readonly number[], seconds: number): Place {
	for (let index = items.length - 1; index >= 0; index -= 1) {
		const start = starts[index] ?? 0;
		if (seconds >= start) {
			const length = items[index]?.select.durationSeconds ?? 0;
			return { index, offset: Math.max(0, Math.min(seconds - start, length - 0.01)) };
		}
	}
	return { index: 0, offset: 0 };
}

/** The spans of `buffered` (one video's seconds) inside the range, on the global clock. */
function mapBuffered(buffered: readonly TimeSpan[], from: number, to: number, start: number): TimeSpan[] {
	const spans: TimeSpan[] = [];
	for (const [a, b] of buffered) {
		const lo = Math.max(a, from);
		const hi = Math.min(b, to);
		if (hi > lo) spans.push([start + lo - from, start + hi - from]);
	}
	return spans;
}

function useStringoutPlayback(items: readonly StringoutItem[]) {
	const playerRef = useRef<PlayerElement | null>(null);
	const local = usePlayerStore();
	const global = usePlayerStore();
	const [index, setIndex] = useState(0);

	const starts = useMemo(() => {
		const list: number[] = [];
		let running = 0;
		for (const item of items) {
			list.push(running);
			running += item.select.durationSeconds;
		}
		return list;
	}, [items]);
	const total = items.reduce((sum, item) => sum + item.select.durationSeconds, 0);
	const safeIndex = Math.min(index, Math.max(0, items.length - 1));

	/* The mutable half, read by store listeners and commands at call time. */
	const live = useRef({
		items,
		starts,
		total,
		index: safeIndex,
		pending: null as PendingSeek | null,
		/* Volume, mute and speed as last set; a newly mounted stream gets them back. */
		audio: { muted: false, volume: 1, rate: 1 },
	});
	live.current.items = items;
	live.current.starts = starts;
	live.current.total = total;
	live.current.index = safeIndex;

	const controller = useMemo(() => {
		const state = live.current;

		const goTo = ({ index: next, offset }: Place, play: boolean) => {
			const item = state.items[next];
			if (!item) return;
			const previous = state.items[state.index];
			const time = item.select.start + offset;
			const player = playerRef.current;
			state.index = next;
			setIndex(next);
			if (player && state.pending === null && previous?.select.videoId === item.select.videoId) {
				seekPlayer(player, time);
				local.set({ currentTime: player.currentTime });
				if (play) void player.play().catch(() => {});
				else player.pause();
				sync();
				return;
			}
			/* Another video: its stream mounts, then onStreamReady seeks there. */
			state.pending = { time, play };
			player?.pause();
			sync();
		};

		const sync = () => {
			const snapshot = local.get();
			const item = state.items[state.index];
			if (!item) return;
			const start = state.starts[state.index] ?? 0;
			const { start: inPoint, end: outPoint, durationSeconds } = item.select;
			const pending = state.pending;
			if (pending === null && snapshot.ready) {
				const player = playerRef.current;
				const playing = !snapshot.paused;
				/* Before the range (a stream that started at 0): jump to it. */
				if (playing && player && snapshot.currentTime < inPoint - 0.25) {
					seekPlayer(player, inPoint);
					return;
				}
				/* At the out point: on to the next range, or stop at the end. */
				if (snapshot.currentTime >= outPoint - SEGMENT_EPSILON && (playing || player?.ended)) {
					if (state.index < state.items.length - 1) {
						goTo({ index: state.index + 1, offset: 0 }, true);
						return;
					}
					player?.pause();
				}
			}
			const localTime = pending ? pending.time : snapshot.currentTime;
			const offset = Math.min(durationSeconds, Math.max(0, localTime - inPoint));
			const switching = pending !== null || !snapshot.ready;
			global.set({
				currentTime: start + offset,
				duration: state.total,
				paused: pending ? !pending.play : snapshot.paused,
				ready: global.get().ready || snapshot.ready,
				started: snapshot.started,
				...(switching
					? {}
					: {
							muted: snapshot.muted,
							volume: snapshot.volume,
							rate: snapshot.rate,
							captions: snapshot.captions,
							buffered: mapBuffered(snapshot.buffered, inPoint, outPoint, start),
						}),
			});
		};

		/* PlayerSurface's onReady: a (new) stream has its metadata. */
		const onStreamReady = () => {
			const player = playerRef.current;
			if (!player) return;
			player.muted = state.audio.muted;
			player.volume = state.audio.volume;
			player.playbackRate = state.audio.rate;
			const pending = state.pending;
			state.pending = null;
			if (pending) {
				seekPlayer(player, pending.time);
				local.set({ currentTime: player.currentTime });
				if (pending.play) void player.play().catch(() => {});
			}
			sync();
		};

		const base = createPlayerCommands(playerRef, local, () => CLOCK_RATE);
		const remember = (run: () => void) => {
			run();
			const player = playerRef.current;
			if (player) state.audio = { muted: player.muted, volume: player.volume, rate: player.playbackRate };
		};

		const seek = (seconds: number, play = !global.get().paused) =>
			goTo(placeAt(state.items, state.starts, Math.min(state.total, Math.max(0, seconds))), play);
		const play = () => {
			if (state.pending) {
				state.pending.play = true;
				sync();
				return;
			}
			/* At the very end, start over. */
			if (global.get().currentTime >= state.total - SEGMENT_EPSILON) seek(0, true);
			else base.play();
		};
		const pause = () => {
			if (state.pending) {
				state.pending.play = false;
				sync();
			}
			base.pause();
		};
		const commands: PlayerCommands = {
			...base,
			play,
			pause,
			toggle: () => (global.get().paused ? play() : pause()),
			seek: (seconds) => seek(seconds),
			seekBy: (seconds) => seek(global.get().currentTime + seconds),
			/* Frames on the global clock, so a step can cross into the next range. */
			step: (delta) => {
				pause();
				const at = global.get().currentTime;
				seek((Math.floor(at * CLOCK_RATE + 1e-3) + delta + 0.25) / CLOCK_RATE, false);
			},
			setVolume: (volume) => remember(() => base.setVolume(volume)),
			toggleMute: () => remember(base.toggleMute),
			setRate: (rate) => remember(() => base.setRate(rate)),
			nudgeRate: (direction) => remember(() => base.nudgeRate(direction)),
		};

		/* P / N: the previous range (or this one's start, past its first second), the next. */
		const stepRange = (direction: 1 | -1) => {
			const into = global.get().currentTime - (state.starts[state.index] ?? 0);
			const target = direction === -1 && into > 1 ? state.index : state.index + direction;
			const next = Math.min(state.items.length - 1, Math.max(0, target));
			goTo({ index: next, offset: 0 }, !global.get().paused);
		};

		return { commands, sync, onStreamReady, stepRange };
	}, [local, global]);

	useEffect(() => local.subscribe(controller.sync), [local, controller]);
	/* The list changed under the player (reorder, removal): re-place the clock. */
	// biome-ignore lint/correctness/useExhaustiveDependencies: items and starts are read through `live`; they trigger the re-sync
	useEffect(() => controller.sync(), [controller, items, starts]);

	return { playerRef, local, global, index: safeIndex, total, starts, ...controller };
}

export function StringoutPlayer({
	items,
	onCurrentChange,
	className,
}: {
	items: readonly StringoutItem[];
	/* The item index on screen, for the list to mark its row. */
	onCurrentChange?: (index: number | null) => void;
	className?: string;
}) {
	const queryClient = useQueryClient();
	const me = useWhoAmI();
	const isPhone = useMobileViewport();
	const fullscreen = useFullscreen();
	const playback = useStringoutPlayback(items);
	const { playerRef, local, global, commands, index, total, starts } = playback;
	const current = items[index];

	const videoIds = useMemo(() => [...new Set(items.map((item) => item.select.videoId))], [items]);
	const sessions = useQueries({
		queries: videoIds.map((videoId) => playbackQueryOptions(videoId, "1080p")),
	});
	const session = current ? sessions[videoIds.indexOf(current.select.videoId)]?.data : undefined;

	const ready = usePlayerSelector(global, (state) => state.ready);
	const paused = usePlayerSelector(global, (state) => state.paused);
	const withHours = total >= 3600;
	/* Range boundaries, as the timeline's ticks (not its two ends). */
	const boundaries = useMemo(() => starts.slice(1), [starts]);

	useEffect(() => {
		onCurrentChange?.(items.length > 0 ? index : null);
	}, [onCurrentChange, index, items.length]);

	const live = ready && items.length > 0;
	const transport = transportShortcuts({ prefix: "stringout", commands, end: total, enabled: live });
	const shortcuts: Shortcut[] = [
		transport.toggle,
		transport.back,
		transport.forward,
		transport.prevFrame,
		transport.nextFrame,
		transport.backSecond,
		transport.forwardSecond,
		{
			id: "stringout.previous",
			label: "Previous range",
			keys: "P",
			group: "Player",
			enabled: live,
			run: () => playback.stepRange(-1),
		},
		{
			id: "stringout.next",
			label: "Next range",
			keys: "N",
			group: "Player",
			enabled: live,
			run: () => playback.stepRange(1),
		},
		transport.start,
		transport.end,
		transport.slower,
		transport.faster,
		transport.mute,
		{
			id: "stringout.fullscreen",
			label: "Full screen",
			keys: "F",
			group: "Player",
			enabled: items.length > 0,
			run: fullscreen.toggle,
		},
	];
	useShortcuts(shortcuts);

	return (
		<div className={cn("overflow-clip rounded-lg", className)}>
			<PlayerStage
				stageRef={fullscreen.ref}
				fullscreen={fullscreen.fullscreen}
				playing={!paused}
				phone={!fullscreen.fullscreen}
				picture={
					session && current ? (
						<PlayerSurface
							/* One stream per video; a range on another video mounts its own. */
							key={current.select.videoId}
							session={session}
							playerRef={playerRef}
							store={local}
							videoId={current.select.videoId}
							title={current.select.name}
							viewerId={me.data?.user.id}
							aspectRatio={16 / 9}
							onReady={playback.onStreamReady}
							onTogglePlay={commands.toggle}
							onToggleFullscreen={fullscreen.toggle}
							onPlaybackError={() =>
								void queryClient.invalidateQueries({
									queryKey: QUERY_KEYS.playback(current.select.videoId, "1080p"),
								})
							}
						/>
					) : null
				}
				timeline={
					<TimelineScrubber
						store={global}
						duration={total}
						frameRate={CLOCK_RATE}
						withHours={withHours}
						disabled={!live}
						shots={boundaries}
						onSeek={commands.seek}
						onScrubStart={commands.pause}
					/>
				}
				controls={
					<PlayerControlBar
						store={global}
						commands={commands}
						frameRate={CLOCK_RATE}
						withHours={withHours}
						ready={live}
						fullscreen={fullscreen.fullscreen}
						onToggleFullscreen={fullscreen.toggle}
						compact={isPhone}
						portalRoot={fullscreen.fullscreen ? fullscreen.element : undefined}
						duration={total}
					/>
				}
			/>
		</div>
	);
}
