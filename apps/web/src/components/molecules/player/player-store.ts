import type MuxVideoElement from "@mux/mux-video";
import { type RefObject, useCallback, useRef, useSyncExternalStore } from "react";
import { FALLBACK_FRAME_RATE } from "#shared/timecode.ts";

/* The player's state as one small external store. PlayerSurface writes it
   from the media element's events (and every animation frame while
   playing, so the playhead and the clock move smoothly); readers subscribe
   to just the slice they draw with usePlayerSelector, so the page doesn't
   re-render 60 times a second while only the timeline needs to. Commands
   act on the element directly: the element is the source of truth and its
   events bring the store along. */

export type TimeSpan = readonly [number, number];

export type PlayerElement = HTMLVideoElement | MuxVideoElement;

export function nativeVideo(player: PlayerElement): HTMLVideoElement {
	return "nativeEl" in player ? player.nativeEl : player;
}

export type PlayerSnapshot = {
	currentTime: number;
	duration: number;
	paused: boolean;
	muted: boolean;
	volume: number;
	rate: number;
	buffered: readonly TimeSpan[];
	/* "none": the asset has no text tracks, so the captions key is absent. */
	captions: "none" | "off" | "on";
	/* The stream's metadata is in. */
	ready: boolean;
	buffering: boolean;
	/* Played at least once (the poster's play glyph goes for good). */
	started: boolean;
	/* The signed storyboard VTT, once the stream's metadata is in. */
	storyboard: string | null;
};

export const INITIAL_PLAYER_SNAPSHOT: PlayerSnapshot = {
	currentTime: 0,
	duration: 0,
	paused: true,
	muted: false,
	volume: 1,
	rate: 1,
	buffered: [],
	captions: "none",
	ready: false,
	buffering: false,
	started: false,
	storyboard: null,
};

export type PlayerStore = {
	get: () => PlayerSnapshot;
	set: (next: Partial<PlayerSnapshot>) => void;
	subscribe: (listener: () => void) => () => void;
};

const sameSpans = (a: readonly TimeSpan[], b: readonly TimeSpan[]) =>
	a.length === b.length && a.every((span, index) => span[0] === b[index]?.[0] && span[1] === b[index]?.[1]);

export function createPlayerStore(initial: Partial<PlayerSnapshot> = {}): PlayerStore {
	let snapshot: PlayerSnapshot = { ...INITIAL_PLAYER_SNAPSHOT, ...initial };
	const listeners = new Set<() => void>();
	return {
		get: () => snapshot,
		set: (next) => {
			let changed = false;
			for (const key of Object.keys(next) as (keyof PlayerSnapshot)[]) {
				const value = next[key];
				if (value === undefined) continue;
				if (key === "buffered") {
					if (!sameSpans(snapshot.buffered, value as readonly TimeSpan[])) changed = true;
				} else if (snapshot[key] !== value) changed = true;
			}
			if (!changed) return;
			const buffered =
				next.buffered && !sameSpans(snapshot.buffered, next.buffered) ? next.buffered : snapshot.buffered;
			snapshot = { ...snapshot, ...next, buffered };
			for (const listener of listeners) listener();
		},
		subscribe: (listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
}

/** One store per mounted page (or per side of compare). */
export function usePlayerStore(initial?: Partial<PlayerSnapshot>) {
	const ref = useRef<PlayerStore | null>(null);
	if (!ref.current) ref.current = createPlayerStore(initial);
	return ref.current;
}

/** A slice of the store; re-renders only when the slice changes (compare with Object.is). */
export function usePlayerSelector<T>(store: PlayerStore, selector: (snapshot: PlayerSnapshot) => T): T {
	const latest = useRef(selector);
	latest.current = selector;
	const read = useCallback(() => latest.current(store.get()), [store]);
	return useSyncExternalStore(store.subscribe, read, read);
}

/* ---- Reading the element ----------------------------------------------- */

export const CORRECTED_TRACK = "Kinema corrections";
type TextTrackish = { kind: string; mode: TextTrackMode };

function captionTracks(player: PlayerElement): TextTrackish[] {
	const list = player.textTracks;
	if (!list) return [];
	const tracks: TextTrackish[] = [];
	for (let index = 0; index < list.length; index += 1) {
		const track = list[index];
		if (track?.label === CORRECTED_TRACK) return [track];
		if (track && (track.kind === "subtitles" || track.kind === "captions")) tracks.push(track);
	}
	return tracks;
}

function readSpans(ranges: TimeRanges | undefined | null): TimeSpan[] {
	if (!ranges) return [];
	const spans: TimeSpan[] = [];
	for (let index = 0; index < ranges.length; index += 1) spans.push([ranges.start(index), ranges.end(index)]);
	return spans;
}

/** Everything the store mirrors, read from the element now. */
export function readPlayer(player: PlayerElement): Partial<PlayerSnapshot> {
	const duration = player.duration;
	const tracks = captionTracks(player);
	return {
		currentTime: player.currentTime,
		duration: Number.isFinite(duration) && duration > 0 ? duration : undefined,
		paused: player.paused,
		muted: player.muted,
		volume: player.volume,
		rate: player.playbackRate,
		buffered: readSpans(player.buffered),
		captions: tracks.length === 0 ? "none" : tracks.some((track) => track.mode === "showing") ? "on" : "off",
	};
}

/* ---- Commands ------------------------------------------------------------ */

export const SEEK_STEP_SECONDS = 10;
export const PLAYBACK_RATES = [0.25, 0.5, 1, 1.5, 2] as const;

export function retryLocalPlayback(player: HTMLVideoElement, store: PlayerStore) {
	const { currentTime, paused, rate } = store.get();
	store.set({ buffering: true });
	player.load();
	// Before metadata arrives, currentTime sets the native element's default playback start.
	player.currentTime = currentTime;
	player.playbackRate = rate;
	if (!paused) void player.play().catch(() => {});
}

export function seekPlayer(player: PlayerElement, seconds: number) {
	const end = Number.isFinite(player.duration) ? player.duration : Number.POSITIVE_INFINITY;
	player.currentTime = Math.min(end, Math.max(0, seconds));
}

/** Moves `delta` frames from the current one, landing a quarter frame in so
 * the decoder never rounds back across the boundary. */
export function stepFrames(player: PlayerElement, delta: number, frameRate: number | null) {
	const fps = frameRate && frameRate > 0 ? frameRate : FALLBACK_FRAME_RATE;
	const frame = Math.floor(player.currentTime * fps + 1e-3);
	seekPlayer(player, (frame + delta + 0.25) / fps);
}

export type PlayerCommands = {
	play: () => void;
	pause: () => void;
	toggle: () => void;
	seek: (seconds: number) => void;
	seekBy: (seconds: number) => void;
	/** Pauses, then moves `delta` frames. */
	step: (delta: number) => void;
	setVolume: (volume: number) => void;
	toggleMute: () => void;
	setRate: (rate: number) => void;
	/** One step along PLAYBACK_RATES. */
	nudgeRate: (direction: 1 | -1) => void;
	toggleCaptions: () => void;
	pictureInPicture: () => void;
};

/** Commands bound to a player ref; the store follows from the element's events. */
export function createPlayerCommands(
	playerRef: RefObject<PlayerElement | null>,
	store: PlayerStore,
	frameRate: () => number | null,
): PlayerCommands {
	const withPlayer = (run: (player: PlayerElement) => void) => () => {
		const player = playerRef.current;
		if (player) run(player);
	};
	const seek = (seconds: number) => {
		const player = playerRef.current;
		if (!player) return;
		seekPlayer(player, seconds);
		store.set({ currentTime: player.currentTime });
	};
	return {
		play: withPlayer((player) => void player.play().catch(() => {})),
		pause: withPlayer((player) => player.pause()),
		toggle: withPlayer((player) => {
			if (player.paused) void player.play().catch(() => {});
			else player.pause();
		}),
		seek,
		seekBy: (seconds) => {
			const player = playerRef.current;
			if (player) seek(player.currentTime + seconds);
		},
		step: (delta) => {
			const player = playerRef.current;
			if (!player) return;
			player.pause();
			stepFrames(player, delta, frameRate());
			store.set({ currentTime: player.currentTime });
		},
		setVolume: (volume) => {
			const player = playerRef.current;
			if (!player) return;
			player.volume = Math.min(1, Math.max(0, volume));
			if (volume > 0 && player.muted) player.muted = false;
		},
		toggleMute: withPlayer((player) => {
			player.muted = !player.muted;
		}),
		setRate: (rate) => {
			const player = playerRef.current;
			if (player) player.playbackRate = rate;
		},
		nudgeRate: (direction) => {
			const player = playerRef.current;
			if (!player) return;
			const index = PLAYBACK_RATES.findIndex((rate) => rate >= player.playbackRate - 1e-3);
			const from = index === -1 ? PLAYBACK_RATES.length - 1 : index;
			const next = PLAYBACK_RATES[Math.min(PLAYBACK_RATES.length - 1, Math.max(0, from + direction))];
			if (next !== undefined) player.playbackRate = next;
		},
		toggleCaptions: withPlayer((player) => {
			const tracks = captionTracks(player);
			const on = tracks.some((track) => track.mode === "showing");
			tracks.forEach((track, index) => {
				track.mode = !on && index === 0 ? "showing" : "disabled";
			});
			store.set({ captions: tracks.length === 0 ? "none" : on ? "off" : "on" });
		}),
		/* The custom element (custom-media-element) exposes the native <video>. */
		pictureInPicture: withPlayer((player) => {
			const video = nativeVideo(player);
			if (!video || !document.pictureInPictureEnabled) return;
			if (document.pictureInPictureElement) void document.exitPictureInPicture().catch(() => {});
			else void video.requestPictureInPicture().catch(() => {});
		}),
	};
}
