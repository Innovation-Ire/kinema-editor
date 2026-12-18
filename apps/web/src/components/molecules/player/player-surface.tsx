import { type ReactNode, type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnnotationEditor } from "#/components/annotate/annotation-editor.tsx";
import { AnnotationView } from "#/components/annotate/annotation-view.tsx";
import { usePictureRect } from "#/components/annotate/use-picture-rect.ts";
import { PlayIcon } from "#/components/icons/icons.tsx";
import { Button } from "#/components/ui/button.tsx";
import { usePhoto } from "#/lib/queries/photos.ts";
import { useTranscript } from "#/lib/queries/transcripts.ts";
import { muxStoryboardUrl, muxThumbnailUrl, playbackSessionIdentity } from "#/lib/queries/videos.ts";
import { cn } from "#/lib/utils.ts";
import type { Annotation, AnnotationShape } from "#shared/annotations.ts";
import { cueLabel } from "#shared/captions.ts";
import type { PlaybackSession } from "#shared/contract.ts";
import { MediaVideo } from "./media-video.tsx";
import { PlayerPoster } from "./player-poster.tsx";
import {
	CORRECTED_TRACK,
	nativeVideo,
	type PlayerElement,
	type PlayerStore,
	readPlayer,
	retryLocalPlayback,
	usePlayerSelector,
} from "./player-store.ts";
import "./player-surface.css";

/* Native local video, or the optional cloud player, with annotations and a
   48px play glyph on the poster before the first play. A click toggles
   playback and a double-click toggles full screen; the page's one control
   bar and timeline do everything else.

   A new session (a refreshed token, or a new quality cap) remounts the
   player on the new tokens and resumes at the same playhead, playing if it
   was. A refresh that lands mid-playback waits for the next pause or
   error, so a token refresh never interrupts someone watching; a quality
   change applies at once, because they asked for it. The element has no
   hotkeys: the page's keymap (lib/shortcuts.ts) owns every key. */

/** An open drawing: the editor over the picture, its toolbar in `toolbarSlot` (the control bar's row). */
export type StageEditor = {
	id: string;
	initialShapes: readonly AnnotationShape[];
	onDone: (shapes: AnnotationShape[]) => void;
	/** Each change, as it happens (the drawing is the draft's from the first stroke). */
	onChange?: (shapes: AnnotationShape[]) => void;
	onDiscard?: () => void;
	/** The frame's corner label and first-time hint. */
	label?: string;
	hint?: string;
	toolbarSlot: HTMLElement | null;
};

type Resume = { time: number; play: boolean };

/* ---- Startup rendition --------------------------------------------------
   hls.js picks the first rendition from its bandwidth estimate (500 kbps
   until it has measured anything). On a weak link a too-high start means
   seconds of black before the first frame, so the estimate starts from
   what this browser last measured (kept after each playback) and from the
   Network Information API's downlink when it reports a slow or
   data-saving connection, whichever is lower. */

const BANDWIDTH_KEY = "kinema.bandwidth-kbps";

type NetworkInformationish = { downlink?: number; effectiveType?: string; saveData?: boolean };

function startupEstimateKbps(): number | undefined {
	if (typeof window === "undefined") return undefined;
	const learned = Number(localStorage.getItem(BANDWIDTH_KEY)) || undefined;
	const connection = (navigator as Navigator & { connection?: NetworkInformationish }).connection;
	let reported: number | undefined;
	if (connection) {
		const slow =
			connection.saveData === true ||
			(connection.effectiveType !== undefined && connection.effectiveType !== "4g") ||
			(connection.downlink !== undefined && connection.downlink > 0 && connection.downlink < 3);
		if (slow) reported = Math.max(200, Math.round((connection.downlink || 0.4) * 1000 * 0.8));
	}
	if (learned === undefined) return reported;
	return reported === undefined ? learned : Math.min(learned, reported);
}

/** Keeps hls.js's measured bandwidth for the next startup. */
function rememberBandwidth(player: PlayerElement | null) {
	const estimate = player && "_hls" in player ? player._hls?.bandwidthEstimate : undefined;
	if (estimate && Number.isFinite(estimate) && estimate > 0) {
		localStorage.setItem(BANDWIDTH_KEY, String(Math.round(estimate / 1000)));
	}
}

const MAX_SESSION_RETRIES = 2;

const NO_ANNOTATIONS: readonly Annotation[] = [];

export function PlayerSurface({
	session,
	playerRef,
	store,
	videoId,
	title,
	viewerId,
	aspectRatio,
	annotations,
	annotationsAt,
	editor = null,
	onReady,
	onPlaybackError,
	onTogglePlay,
	onToggleFullscreen,
	muted,
	posterPlay = true,
	className,
	children,
}: {
	session: PlaybackSession;
	playerRef: RefObject<PlayerElement | null>;
	store: PlayerStore;
	videoId: string;
	title: string;
	viewerId: string | undefined;
	aspectRatio: number;
	/** Annotations showing at the playhead. */
	annotations?: readonly Annotation[];
	/** Or: the annotations at a time, read by the layer itself as the playhead
	 * moves (same array back until the set changes), so playback re-renders
	 * the layer, not the page. */
	annotationsAt?: (seconds: number) => readonly Annotation[];
	/** Drawing is open: the drawing surface replaces the annotations and clicks draw. */
	editor?: StageEditor | null;
	onReady?: () => void;
	/** The stream failed; the caller refetches the session. */
	onPlaybackError: () => void;
	/** A click on the picture; defaults to toggling this player. */
	onTogglePlay?: () => void;
	onToggleFullscreen?: () => void;
	/** Compare's silent side. */
	muted?: boolean;
	/** The round play glyph before the first play; compare shows one, on B. */
	posterPlay?: boolean;
	className?: string;
	/** Labels or overlays laid over the picture (compare's A/B chips). */
	children?: ReactNode;
}) {
	const [active, setActive] = useState(session);
	const [estimateKbps] = useState(startupEstimateKbps);
	const [resume, setResume] = useState<Resume | null>(null);
	const pending = useRef<PlaybackSession | null>(null);
	/* Errors since the stream last played; a stream that keeps failing on
	   fresh tokens is broken, not expired, so stop asking for new ones. */
	const failures = useRef(0);
	const surfaceRef = useRef<HTMLDivElement | null>(null);
	const [surface, setSurface] = useState<HTMLDivElement | null>(null);
	const attachSurface = useCallback((element: HTMLDivElement | null) => {
		surfaceRef.current = element;
		setSurface(element);
	}, []);
	// Bumped when a (new) player has its metadata, to re-measure the picture.
	const [mediaKey, setMediaKey] = useState(0);
	const started = usePlayerSelector(store, (state) => state.started);
	const paused = usePlayerSelector(store, (state) => state.paused);

	const swapTo = useCallback(
		(next: PlaybackSession) => {
			const player = playerRef.current;
			pending.current = null;
			setResume({ time: player?.currentTime ?? 0, play: player ? !player.paused : false });
			setActive(next);
		},
		[playerRef],
	);

	useEffect(() => {
		if (playbackSessionIdentity(session) === playbackSessionIdentity(active)) return;
		const player = playerRef.current;
		if (session.maxResolution !== active.maxResolution || !player || player.paused) swapTo(session);
		else pending.current = session;
	}, [session, active, playerRef, swapTo]);

	const sync = useCallback(() => {
		const player = playerRef.current;
		if (player) store.set(readPlayer(player));
	}, [playerRef, store]);

	/* While playing, read the playhead every frame so the timeline and the
	   clock move continuously (timeupdate alone ticks about four times a
	   second). */
	useEffect(() => {
		if (paused) return;
		let frame = 0;
		const tick = () => {
			const player = playerRef.current;
			if (player) store.set({ currentTime: player.currentTime });
			frame = requestAnimationFrame(tick);
		};
		frame = requestAnimationFrame(tick);
		return () => cancelAnimationFrame(frame);
	}, [paused, playerRef, store]);

	useEffect(() => {
		const player = playerRef.current;
		if (player && muted !== undefined) player.muted = muted;
	});

	useEffect(() => () => rememberBandwidth(playerRef.current), [playerRef]);

	const corrections = useTranscript(videoId, true).data;
	/* Captions start on, as they did under Mux Player (media-chrome's
	   `defaultsubtitles`): when the stream's caption track arrives it shows,
	   unless captions were turned off on this page (the store outlives a
	   remount on new tokens). The first track, as the captions key picks. */
	// biome-ignore lint/correctness/useExhaustiveDependencies: a new token remounts the element, so listen on the new one
	useEffect(() => {
		const player = playerRef.current;
		const list = player?.textTracks;
		if (!player || !list) return;
		if (corrections?.revision) {
			const enabled = store.get().captions !== "off";
			const track =
				Array.from(list).find((entry) => entry.label === CORRECTED_TRACK) ??
				nativeVideo(player).addTextTrack("captions", CORRECTED_TRACK, corrections.language ?? "");
			track.mode = "hidden";
			for (const cue of Array.from(track.cues ?? [])) track.removeCue(cue);
			for (const cue of corrections.cues)
				track.addCue(
					new VTTCue(cue.start, cue.end, cueLabel(cue).replaceAll("&", "&amp;").replaceAll("<", "&lt;")),
				);
			const disableGeneratedTracks = () => {
				for (const entry of Array.from(list)) {
					if (entry !== track && (entry.kind === "captions" || entry.kind === "subtitles"))
						entry.mode = "disabled";
				}
			};
			disableGeneratedTracks();
			track.mode = enabled ? "showing" : "disabled";
			store.set(readPlayer(player));
			list.addEventListener("addtrack", disableGeneratedTracks);
			return () => list.removeEventListener("addtrack", disableGeneratedTracks);
		}
		const onAdd = (event: TrackEvent) => {
			const kind = event.track?.kind;
			if (kind !== "captions" && kind !== "subtitles") return;
			if (store.get().captions !== "off") {
				const tracks = Array.from(list).filter(
					(track) => track.kind === "captions" || track.kind === "subtitles",
				);
				if (!tracks.some((track) => track.mode === "showing") && tracks[0]) tracks[0].mode = "showing";
			}
			store.set(readPlayer(player));
		};
		list.addEventListener("addtrack", onAdd);
		return () => list.removeEventListener("addtrack", onAdd);
	}, [active, playerRef, store, corrections, mediaKey]);

	const drawing = editor !== null;
	/* Mux Data's view metadata (Mux Player took these as metadata-* attributes). */
	const metadata = useMemo(
		() => ({ video_id: videoId, video_title: title, viewer_user_id: viewerId }),
		[videoId, title, viewerId],
	);

	return (
		<div
			ref={attachSurface}
			data-slot="player-surface"
			className={cn("relative size-full overflow-clip bg-black", className)}
		>
			{started ? null : <PlayerPoster session={active} />}
			{/* The poster is the same signed thumbnail PlayerPoster draws (with
			    signed tokens Mux ignores a thumbnail time), shown by the
			    <video> itself until its first frame, so starting playback
			    never flashes black. crossorigin and playsinline as Mux Player
			    set them (captions from Mux's host; inline on iOS). */}
			<MediaVideo
				key={playbackSessionIdentity(active)}
				ref={playerRef}
				playbackId={active.provider === "local" ? undefined : active.playbackId}
				src={active.provider === "local" ? active.src : undefined}
				type={active.provider === "local" ? active.contentType : undefined}
				/* The stream's token. It must be playbackToken: mux-video builds
				   the stream URL from that attribute, and its `tokens` property
				   never reaches the URL (@mux/mux-video 0.31.6 base.mjs), so the
				   manifest would load unsigned and fail with 403. The poster and
				   storyboard URLs are built here, signed with their own tokens. */
				playbackToken={active.provider === "local" ? undefined : active.playbackToken}
				streamType="on-demand"
				initialBandwidthEstimateKbps={estimateKbps}
				startTime={resume?.time}
				poster={muxThumbnailUrl(active)}
				crossOrigin={active.provider === "local" ? "use-credentials" : ""}
				playsInline
				metadata={active.provider === "local" ? undefined : metadata}
				disableTracking={active.provider === "local"}
				muted={muted}
				className="kinema-player absolute inset-0 block size-full"
				style={{ aspectRatio: String(aspectRatio) }}
				onLoadedMetadata={() => {
					const player = playerRef.current;
					if (active.provider === "local" && player && resume) {
						player.currentTime = resume.time;
						setResume(null);
					}
					setMediaKey((key) => key + 1);
					sync();
					store.set({ ready: true, storyboard: muxStoryboardUrl(active) });
					if (resume?.play) void player?.play().catch(() => {});
					onReady?.();
				}}
				onDurationChange={sync}
				onTimeUpdate={sync}
				onSeeking={sync}
				onSeeked={sync}
				onProgress={sync}
				onVolumeChange={sync}
				onRateChange={sync}
				onPlay={() => {
					store.set({ started: true });
					sync();
				}}
				onWaiting={() => store.set({ buffering: true })}
				onCanPlay={() => store.set({ buffering: false })}
				onPlaying={() => {
					store.set({ buffering: false });
					failures.current = 0;
				}}
				onPause={() => {
					store.set({ buffering: false });
					sync();
					rememberBandwidth(playerRef.current);
					if (pending.current) swapTo(pending.current);
				}}
				onEnded={sync}
				onError={() => {
					const player = playerRef.current;
					const canRetry = !pending.current && failures.current < MAX_SESSION_RETRIES;
					if (canRetry && active.provider === "local" && player)
						retryLocalPlayback(nativeVideo(player), store);
					else {
						store.set({ buffering: false });
						sync();
					}
					if (pending.current) swapTo(pending.current);
					else if (canRetry) {
						failures.current += 1;
						onPlaybackError();
					}
				}}
			/>
			{/* The picture takes clicks for play and double-clicks for full
			    screen; keyboards use Space and F (the control bar has both). */}
			{drawing ? null : (
				<div
					aria-hidden
					data-slot="player-click-target"
					className="absolute inset-0 cursor-pointer"
					onClick={() => {
						if (onTogglePlay) onTogglePlay();
						else {
							const player = playerRef.current;
							if (player?.paused) void player.play().catch(() => {});
							else player?.pause();
						}
					}}
					onDoubleClick={onToggleFullscreen}
				/>
			)}
			{surface ? (
				<AnnotationLayer
					surface={surface}
					playerRef={playerRef}
					aspectRatio={aspectRatio}
					remeasureKey={mediaKey}
					store={store}
					annotations={annotations}
					annotationsAt={annotationsAt}
					editor={editor}
				/>
			) : null}
			{posterPlay && !started && !drawing ? (
				<div
					aria-hidden
					data-slot="poster-play"
					className="pointer-events-none absolute top-1/2 left-1/2 grid size-12 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full bg-black/60 text-white"
				>
					<PlayIcon weight="fill" className="size-5 translate-x-px" />
				</div>
			) : null}
			{children}
		</div>
	);
}

/* Annotations, or the drawing surface, laid exactly over the picture: the
   player's box narrowed to the frame inside its letterbox or pillarbox. */
export function PhotoSurface({
	video,
	store,
	editor = null,
	annotationsAt,
	onToggleFullscreen,
}: {
	video: { id: string; title: string };
	store: PlayerStore;
	editor?: StageEditor | null;
	annotationsAt?: (seconds: number) => readonly Annotation[];
	onToggleFullscreen: () => void;
}) {
	const query = usePhoto(video.id, true);
	const image = useRef<HTMLImageElement>(null);
	const [surface, setSurface] = useState<HTMLDivElement | null>(null);
	const [aspect, setAspect] = useState(0);
	const [failed, setFailed] = useState("");
	if (query.isError || failed === query.data?.url)
		return (
			<div className="grid size-full place-items-center">
				<Button
					variant="secondary"
					onClick={() => {
						setFailed("");
						void query.refetch();
					}}
				>
					Retry photo
				</Button>
			</div>
		);
	return (
		<div ref={setSurface} className="relative size-full overflow-clip bg-black">
			{query.data ? (
				<img
					ref={image}
					onDoubleClick={editor ? undefined : onToggleFullscreen}
					src={query.data.url}
					alt={video.title}
					draggable={false}
					className="size-full object-contain"
					onLoad={(event) => {
						const img = event.currentTarget;
						setAspect(img.naturalWidth / img.naturalHeight);
						store.set({ ready: true, currentTime: 0 });
					}}
					onError={(event) => setFailed(event.currentTarget.src)}
				/>
			) : null}
			{surface && aspect > 0 ? (
				<AnnotationLayer
					surface={surface}
					playerRef={image}
					aspectRatio={aspect}
					remeasureKey={aspect}
					store={store}
					annotations={undefined}
					annotationsAt={annotationsAt}
					editor={editor}
				/>
			) : null}
		</div>
	);
}

function AnnotationLayer({
	surface,
	playerRef,
	aspectRatio,
	remeasureKey,
	store,
	annotations: given,
	annotationsAt,
	editor,
}: {
	surface: HTMLDivElement;
	playerRef: RefObject<PlayerElement | HTMLImageElement | null>;
	aspectRatio: number;
	remeasureKey: number;
	store: PlayerStore;
	annotations: readonly Annotation[] | undefined;
	annotationsAt: ((seconds: number) => readonly Annotation[]) | undefined;
	editor: StageEditor | null;
}) {
	const atPlayhead = usePlayerSelector(store, (state) =>
		annotationsAt ? annotationsAt(state.currentTime) : NO_ANNOTATIONS,
	);
	const annotations = given ?? atPlayhead;
	const surfaceRef = useRef(surface);
	surfaceRef.current = surface;
	const rect = usePictureRect(surfaceRef, playerRef, { fallbackAspect: aspectRatio, remeasureKey });
	if (rect.width === 0 || rect.height === 0) return null;
	if (editor) {
		return (
			<AnnotationEditor
				key={editor.id}
				rect={rect}
				initialShapes={editor.initialShapes}
				onDone={editor.onDone}
				onChange={editor.onChange}
				onDiscard={editor.onDiscard}
				label={editor.label}
				hint={editor.hint}
				toolbarSlot={editor.toolbarSlot}
			/>
		);
	}
	if (annotations.length === 0) return null;
	return (
		<div
			className="pointer-events-none absolute"
			style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
		>
			<AnnotationView annotations={annotations} label="Annotation on this frame" />
		</div>
	);
}
