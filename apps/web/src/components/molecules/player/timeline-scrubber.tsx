import {
	type CSSProperties,
	type KeyboardEvent,
	memo,
	type PointerEvent,
	type ReactNode,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { AnnotationView } from "#/components/annotate/annotation-view.tsx";
import { Avatar, AvatarFallback, AvatarImage } from "#/components/ui/avatar.tsx";
import { Button } from "#/components/ui/button.tsx";
import { initials } from "#/components/video/format.ts";
import { Timecode } from "#/components/video/timecode.tsx";
import { cn } from "#/lib/utils.ts";
import type { Annotation } from "#shared/annotations.ts";
import { FALLBACK_FRAME_RATE, formatTimecode, spokenTimecode } from "#shared/timecode.ts";
import { type PlayerStore, type TimeSpan, usePlayerSelector } from "./player-store.ts";
import { type Storyboard, StoryboardFrame, StoryboardPreview } from "./storyboard-preview.tsx";

/* The one timeline: 32px tall,
   a 12px marker lane over a 4px track.

   - The track is the seek control: role="slider" labelled "Seek", with the
     spoken timecode as its value text. ←/→ move one frame while paused (5 s
     while playing), ⇧←/⇧→ one second, PageUp/PageDown ten, Home/End to the
     ends. A press on the track seeks and a drag scrubs (pointer captured).
   - A drag across the marker lane (the strip above the track; the cursor
     turns and the preview says "Drag to mark a span"), or a ⇧-drag
     anywhere, marks an in/out selection instead (I and O at the playhead,
     from the page's keymap, do the same).
   - Comment markers are buttons in a list after the slider, so Tab reaches
     them: open dots in the island's key white, resolved ones faint, an
     annotated one a target (ring and dot). A span comment is also a 4px
     bar from in to out; clicking the bar is clicking its marker (the page
     selects the span and plays it), and hovering it shows the marker's
     card. Dots closer than 8px merge into a count.
   - Hover shows the storyboard frame at the pointer or a marker's card.
     The track and playhead dot grow on hover. The playhead position
     follows the time immediately, with a hairline only while scrubbing.

   Its data-slot stays "comment-timeline", the name the playback and web
   benches find it by.

   Playback never re-renders this component: the played bar, the playhead
   and the slider's value are written to the DOM from a store subscription,
   so a playing video costs no React work here. Markers are memoised, so a
   hover or a scrub re-renders the strip, not every marker. */

export type TimelineMarker = {
	id: string;
	time: number;
	range?: TimeSpan | null;
	tone: "open" | "resolved";
	annotated: boolean;
	author: { name: string; avatarUrl: string | null };
	text: string;
	annotation?: Annotation | null;
	/* Compare: A's markers show at half strength. */
	faded?: boolean;
};

/* Dots closer than this (px) merge into one count bubble. */
const CLUSTER_PX = 8;
/* Pointer travel (px) before a ⇧-press becomes a selection drag. */
const DRAG_PX = 3;
/* The marker lane: the strip above the track (it starts at 16px). A drag
   that starts here marks a span instead of scrubbing. */
const LANE_PX = 13;
const PREVIEW_WIDTH = 160;
const CARD_WIDTH = 256;

type Cluster = { position: number; markers: TimelineMarker[] };

function cluster(markers: readonly TimelineMarker[], duration: number, width: number): Cluster[] {
	const sorted = [...markers].sort((a, b) => a.time - b.time);
	const clusters: Cluster[] = [];
	for (const marker of sorted) {
		const position = Math.min(1, Math.max(0, marker.time / duration));
		const last = clusters.at(-1);
		if (last && (position - last.position) * width < CLUSTER_PX) last.markers.push(marker);
		else clusters.push({ position, markers: [marker] });
	}
	return clusters;
}

/** Centres a box of any size on `x` but keeps it inside 0…`width`: a translate for its own width. */
const centredWithin = (x: number, width: number) =>
	`translateX(clamp(${-x}px, -50%, calc(${width - x}px - 100%)))`;

/** Keeps a box of `size` px centred on `x` inside 0…`width` (bleeding `bleed` px past each end). */
const clampBox = (x: number, size: number, width: number, bleed = 12) =>
	Math.min(width - size + bleed, Math.max(-bleed, x - size / 2));

export function TimelineScrubber({
	label = "Seek",
	store,
	duration: durationOverride,
	frameRate,
	withHours,
	disabled = false,
	inert = false,
	markers = [],
	selectedMarkerId = null,
	selection = null,
	shots,
	qc,
	endedFrom = null,
	storyboard,
	selectionPopover,
	onSeek,
	onScrubStart,
	onScrubEnd,
	onSelect,
	onMarker,
	className,
}: {
	label?: string;
	store: PlayerStore;
	/** Compare spans the longer side; defaults to the store's duration. */
	duration?: number;
	frameRate: number | null;
	withHours: boolean;
	/** Not ready: the track alone, no markers, no seeking. */
	disabled?: boolean;
	/** Drawing: shown at 40%, ignores the pointer and the keys. */
	inert?: boolean;
	markers?: readonly TimelineMarker[];
	selectedMarkerId?: string | null;
	/** The in/out selection. */
	selection?: TimeSpan | null;
	/** Shot boundaries (seconds), as hairline ticks through the track. */
	shots?: readonly number[];
	/** QC findings, as small triangles in the marker lane. */
	qc?: readonly { time: number; label: string }[];
	/** Compare: past this time one side has ended; the track is hatched there. */
	endedFrom?: number | null;
	storyboard?: Storyboard;
	/** The RangePopover, floated above the selection. */
	selectionPopover?: ReactNode;
	onSeek: (seconds: number) => void;
	onScrubStart?: () => void;
	onScrubEnd?: () => void;
	onSelect?: (range: TimeSpan | null) => void;
	onMarker?: (id: string) => void;
	className?: string;
}) {
	const storeDuration = usePlayerSelector(store, (state) => state.duration);
	const buffered = usePlayerSelector(store, (state) => state.buffered);
	const paused = usePlayerSelector(store, (state) => state.paused);
	const duration = durationOverride ?? storeDuration;
	const live = !disabled && duration > 0;
	const areaRef = useRef<HTMLDivElement>(null);
	const [width, setWidth] = useState(0);
	const [hover, setHover] = useState<number | null>(null);
	const [hoverLane, setHoverLane] = useState(false);
	const [card, setCard] = useState<Cluster | null>(null);
	const press = useRef<{
		mode: "scrub" | "select";
		pointerId: number;
		x: number;
		anchor: number;
		moved: boolean;
		/* A press on a span comment's bar: a click picks it, a drag marks a span. */
		rangeId: string | null;
	} | null>(null);
	const [dragging, setDragging] = useState(false);
	/* Where a scrub is, for its preview frame. */
	const [scrubAt, setScrubAt] = useState<number | null>(null);
	const sliderRef = useRef<HTMLDivElement>(null);
	const playedRef = useRef<HTMLDivElement>(null);
	const playheadRef = useRef<HTMLDivElement>(null);
	const onMarkerRef = useRef(onMarker);
	onMarkerRef.current = onMarker;
	const pickMarker = useCallback((id: string) => onMarkerRef.current?.(id), []);

	useLayoutEffect(() => {
		const area = areaRef.current;
		if (!area) return;
		const measure = () => setWidth(area.getBoundingClientRect().width);
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(area);
		return () => observer.disconnect();
	}, []);

	// A marker card left open by a marker that went away (filtered, deleted).
	useEffect(() => {
		if (card && !card.markers.every((marker) => markers.some((entry) => entry.id === marker.id)))
			setCard(null);
	}, [card, markers]);

	const share = (seconds: number) => (duration > 0 ? Math.min(1, Math.max(0, seconds / duration)) : 0);
	const pct = (seconds: number) => `${share(seconds) * 100}%`;
	const timeAt = (clientX: number) => {
		const box = areaRef.current?.getBoundingClientRect();
		if (!box || box.width === 0) return 0;
		return Math.min(1, Math.max(0, (clientX - box.left) / box.width)) * duration;
	};
	const frame = 1 / (frameRate && frameRate > 0 ? frameRate : FALLBACK_FRAME_RATE);

	const inLane = (event: PointerEvent<HTMLDivElement>) =>
		event.clientY - event.currentTarget.getBoundingClientRect().top < LANE_PX;

	const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
		if (!live || inert || event.button !== 0) return;
		const at = timeAt(event.clientX);
		event.currentTarget.setPointerCapture(event.pointerId);
		const lane = inLane(event);
		const mode = onSelect && (event.shiftKey || lane) ? "select" : "scrub";
		const rangeId =
			lane && event.target instanceof Element
				? (event.target.closest<HTMLElement>("[data-range-id]")?.dataset.rangeId ?? null)
				: null;
		press.current = { mode, pointerId: event.pointerId, x: event.clientX, anchor: at, moved: false, rangeId };
		setDragging(true);
		if (mode === "scrub") {
			onScrubStart?.();
			setScrubAt(at);
			onSeek(at);
		}
	};

	const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
		if (!live || inert) return;
		const at = timeAt(event.clientX);
		if (event.pointerType === "mouse") {
			setHover(at);
			setHoverLane(onSelect !== undefined && inLane(event));
		}
		const current = press.current;
		if (!current || current.pointerId !== event.pointerId) return;
		current.moved ||= Math.abs(event.clientX - current.x) >= DRAG_PX;
		if (current.mode === "scrub") {
			setScrubAt(at);
			onSeek(at);
		} else if (current.moved) onSelect?.([Math.min(current.anchor, at), Math.max(current.anchor, at)]);
	};

	const endPress = (event: PointerEvent<HTMLDivElement>) => {
		const current = press.current;
		if (!current || current.pointerId !== event.pointerId) return;
		press.current = null;
		setDragging(false);
		setScrubAt(null);
		if (current.mode === "scrub") onScrubEnd?.();
		else if (!current.moved && current.rangeId) pickMarker(current.rangeId);
		else if (!current.moved) onSelect?.(null);
	};

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (!live || inert || event.metaKey || event.ctrlKey || event.altKey) return;
		const currentTime = store.get().currentTime;
		const fine = paused ? frame : 5;
		let next: number | null = null;
		switch (event.key) {
			case "ArrowLeft":
			case "ArrowDown":
				next = currentTime - (event.shiftKey ? 1 : fine);
				break;
			case "ArrowRight":
			case "ArrowUp":
				next = currentTime + (event.shiftKey ? 1 : fine);
				break;
			case "PageDown":
				next = currentTime - 10;
				break;
			case "PageUp":
				next = currentTime + 10;
				break;
			case "Home":
				next = 0;
				break;
			case "End":
				next = duration;
				break;
			default:
				return;
		}
		event.preventDefault();
		/* A frame step lands a quarter frame in, as the player's step does. */
		const target =
			paused && !event.shiftKey && event.key.startsWith("Arrow")
				? (Math.floor(currentTime / frame + 1e-3) + (next > currentTime ? 1 : -1) + 0.25) * frame
				: next;
		onSeek(Math.min(duration, Math.max(0, target)));
	};

	const clusters = useMemo(
		() => (live && width > 0 ? cluster(markers, duration, width) : []),
		[live, width, markers, duration],
	);
	const ranged = useMemo(
		() => (live ? markers.filter((marker) => marker.range && marker.range[1] > marker.range[0]) : []),
		[live, markers],
	);

	/* The moving parts, written straight to the DOM on every store change.
	   The slider's spoken value updates at most four times a second while
	   playing (and at once when paused), so screen readers aren't flooded. */
	useLayoutEffect(() => {
		let spokenBucket = -1;
		const apply = () => {
			const { currentTime: time, paused: isPaused } = store.get();
			const at = duration > 0 ? Math.min(1, Math.max(0, time / duration)) : 0;
			// `scale`, not `transform`: Tailwind's scale-x-0 sets the scale property.
			if (playedRef.current) playedRef.current.style.scale = `${at} 1`;
			if (playheadRef.current) playheadRef.current.style.left = `${at * 100}%`;
			const slider = sliderRef.current;
			if (!slider) return;
			const bucket = isPaused ? -2 - time : Math.floor(time * 4);
			if (bucket === spokenBucket) return;
			spokenBucket = bucket;
			slider.setAttribute("aria-valuenow", String(Math.round(time * 1000) / 1000));
			slider.setAttribute(
				"aria-valuetext",
				live ? `${spokenTimecode(time, frameRate)} of ${spokenTimecode(duration, frameRate)}` : "Not ready",
			);
		};
		apply();
		return store.subscribe(apply);
	}, [store, duration, live, frameRate]);
	const showPreview = hover !== null && card === null && !dragging;
	const scrubPreview = dragging ? scrubAt : null;
	const previewTime = scrubPreview ?? (showPreview ? hover : null);
	const selectionWidth = selection ? Math.max(0, share(selection[1]) - share(selection[0])) : 0;

	return (
		<div
			data-slot="comment-timeline"
			className={cn(
				"relative h-(--timeline-height) max-md:h-11 shrink-0 px-3 select-none",
				inert && "pointer-events-none opacity-40",
				className,
			)}
			inert={inert || undefined}
		>
			<div ref={areaRef} className="relative h-full">
				{/* A custom slider: the scrubber carries markers, ranges and a
				    storyboard preview inside one 32px strip, which the Slider
				    primitive's single-thumb track can't hold. */}
				<div
					ref={sliderRef}
					role="slider"
					tabIndex={live ? 0 : -1}
					aria-label={label}
					aria-valuemin={0}
					aria-valuemax={Math.round(duration * 1000) / 1000}
					/* A constant for React: the store subscription above writes the
					   live value, and React never rewrites an unchanged prop. */
					aria-valuenow={0}
					aria-disabled={!live || undefined}
					data-scrubbing={scrubPreview !== null || undefined}
					className={cn(
						"group/scrub absolute inset-0 touch-none rounded-xs outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring",
						live && (hoverLane ? "cursor-ew-resize" : "cursor-pointer"),
					)}
					onPointerDown={onPointerDown}
					onPointerMove={onPointerMove}
					onPointerUp={endPress}
					onPointerCancel={endPress}
					onPointerLeave={() => {
						setHover(null);
						setHoverLane(false);
					}}
					onKeyDown={onKeyDown}
				>
					{/* Track: played, buffered, the rest. */}
					<div
						aria-hidden
						className={cn(
							"absolute inset-x-0 top-4 h-1 origin-center overflow-clip rounded-full bg-foreground/10 transition-[scale] duration-(--duration-fast) ease-out motion-reduce:transition-none",
							live && "group-hover/scrub:scale-y-150 group-data-scrubbing/scrub:scale-y-150",
						)}
					>
						{live
							? buffered.map(([start, end]) => (
									<div
										key={`${start}-${end}`}
										className="absolute inset-y-0 bg-foreground/25"
										style={{ left: pct(start), width: `${(share(end) - share(start)) * 100}%` }}
									/>
								))
							: null}
						{live && endedFrom !== null && endedFrom < duration ? (
							<div
								data-slot="timeline-ended"
								className="absolute inset-y-0 right-0 bg-[repeating-linear-gradient(135deg,var(--color-foreground)_0_1px,transparent_1px_4px)] opacity-20"
								style={{ left: pct(endedFrom) }}
							/>
						) : null}
						{live ? (
							<div
								ref={playedRef}
								className="absolute inset-y-0 left-0 w-full origin-left scale-x-0 bg-foreground"
							/>
						) : null}
						{live && shots
							? shots.map((time) => (
									<div
										key={time}
										className="absolute inset-y-0 w-px bg-foreground/15"
										style={{ left: pct(time) }}
									/>
								))
							: null}
					</div>
					{/* Span comments: a 4px bar through the marker lane. A click on it
					    is a click on its marker (keyboards use the marker). */}
					{ranged.map((marker) =>
						marker.range ? (
							<div
								key={marker.id}
								aria-hidden
								data-slot="timeline-range"
								data-range-id={marker.id}
								data-selected={marker.id === selectedMarkerId || undefined}
								className={cn(
									"absolute top-1.5 h-1 -translate-y-1/2 cursor-pointer rounded-full bg-foreground/50 transition-[background-color] duration-(--duration-fast) ease-out hover:bg-foreground/80 data-following:bg-foreground data-selected:bg-foreground",
									marker.tone === "resolved" && "bg-faint-foreground",
									marker.faded && "opacity-50",
								)}
								style={{
									left: pct(marker.range[0]),
									width: `${(share(marker.range[1]) - share(marker.range[0])) * 100}%`,
								}}
								onPointerEnter={(event) => {
									if (event.pointerType === "mouse" && marker.range)
										setCard({ position: share(marker.range[0]), markers: [marker] });
								}}
								onPointerLeave={() => setCard(null)}
							/>
						) : null,
					)}
					{/* QC findings. */}
					{live && qc
						? qc.map((finding) => (
								<div
									key={`${finding.time}-${finding.label}`}
									aria-hidden
									data-slot="timeline-qc"
									className="absolute top-0.5 size-0 -translate-x-1/2 border-x-[3px] border-b-[6px] border-x-transparent border-b-status-waiting"
									style={{ left: pct(finding.time) }}
								/>
							))
						: null}
					{/* The in/out selection: a band through lane and track. */}
					{live && selection ? (
						<div
							aria-hidden
							data-slot="timeline-selection"
							className="absolute top-0 h-5.5 rounded-xs border-x-2 border-info bg-info/20"
							style={{ left: pct(selection[0]), width: `${selectionWidth * 100}%` }}
						/>
					) : null}
					{/* The dot sits on the track. Scrubbing adds a precision line through the marker lane. */}
					{live ? (
						<div
							ref={playheadRef}
							aria-hidden
							data-slot="timeline-playhead"
							className="pointer-events-none absolute inset-y-0 left-0 w-0 -translate-x-1/2 bg-foreground group-data-scrubbing/scrub:w-px"
						>
							<div className="absolute top-4.5 left-1/2 size-2 -translate-1/2 rounded-full bg-foreground transition-[scale,box-shadow] duration-(--duration-fast) ease-out motion-reduce:transition-none group-hover/scrub:scale-150 group-hover/scrub:shadow-(--elevation-1) group-focus-visible/scrub:scale-150 group-focus-visible/scrub:shadow-(--elevation-1) group-data-scrubbing/scrub:scale-150 group-data-scrubbing/scrub:shadow-(--elevation-1)" />
						</div>
					) : null}
				</div>
				{/* Markers: Tab stops after the slider. */}
				{clusters.length > 0 ? (
					<MarkerList
						clusters={clusters}
						selectedMarkerId={selectedMarkerId}
						frameRate={frameRate}
						withHours={withHours}
						onPick={pickMarker}
						onPeek={setCard}
					/>
				) : null}
				{/* In and out timecodes above the selection's edges. */}
				{live && selection && width > 0 ? (
					<>
						<TimeChip
							seconds={selection[0]}
							frameRate={frameRate}
							withHours={withHours}
							x={share(selection[0]) * width}
							width={width}
						/>
						{selection[1] > selection[0] ? (
							<TimeChip
								seconds={selection[1]}
								frameRate={frameRate}
								withHours={withHours}
								x={share(selection[1]) * width}
								width={width}
							/>
						) : null}
						{selectionPopover ? (
							<div
								className="absolute bottom-full z-10 mb-8"
								style={{ left: share((selection[0] + selection[1]) / 2) * width }}
							>
								<div
									className="w-max"
									style={{
										transform: centredWithin(share((selection[0] + selection[1]) / 2) * width, width),
									}}
								>
									{selectionPopover}
								</div>
							</div>
						) : null}
					</>
				) : null}
				{/* The storyboard frame at the pointer (or the playhead while scrubbing). */}
				{live && previewTime !== null && width > 0 ? (
					<StoryboardPreview
						storyboard={storyboard}
						seconds={previewTime}
						frameRate={frameRate}
						withHours={withHours}
						hint={hoverLane && !dragging && !selection ? "Drag to mark a span" : undefined}
						className="absolute bottom-full mb-2"
						style={{ left: clampBox(share(previewTime) * width, PREVIEW_WIDTH, width), width: PREVIEW_WIDTH }}
					/>
				) : null}
				{/* A marker's card, in place of the preview. */}
				{live && card && width > 0 ? (
					<MarkerCard
						group={card}
						storyboard={storyboard}
						frameRate={frameRate}
						withHours={withHours}
						style={{ left: clampBox(card.position * width, CARD_WIDTH, width), width: CARD_WIDTH }}
					/>
				) : null}
			</div>
		</div>
	);
}

function TimeChip({
	seconds,
	frameRate,
	withHours,
	x,
	width,
}: {
	seconds: number;
	frameRate: number | null;
	withHours: boolean;
	x: number;
	width: number;
}) {
	return (
		<span
			aria-hidden
			className="pointer-events-none absolute bottom-full mb-1 rounded-xs bg-info px-1 font-mono text-micro text-white tabular-nums"
			style={{ left: x, transform: centredWithin(x, width) }}
		>
			<Timecode seconds={seconds} frameRate={frameRate} withHours={withHours} />
		</span>
	);
}

function markerLabel(group: Cluster, frameRate: number | null, withHours: boolean) {
	const [first] = group.markers;
	if (!first) return "";
	const time = first.range
		? `${formatTimecode(first.range[0], frameRate, withHours)} to ${formatTimecode(first.range[1], frameRate, withHours)}`
		: formatTimecode(first.time, frameRate, withHours);
	if (group.markers.length > 1) return `${group.markers.length} comments at ${time}`;
	return `${first.author.name} at ${time}${first.annotated ? ", with a drawing" : ""}${first.tone === "resolved" ? ", resolved" : ""}`;
}

/* Memoised with stable callbacks: hovering or scrubbing the strip doesn't
   re-render the markers. */
const MarkerList = memo(function MarkerList({
	clusters,
	selectedMarkerId,
	frameRate,
	withHours,
	onPick,
	onPeek,
}: {
	clusters: readonly Cluster[];
	selectedMarkerId: string | null;
	frameRate: number | null;
	withHours: boolean;
	onPick: (id: string) => void;
	onPeek: (group: Cluster | null) => void;
}) {
	return (
		<ul aria-label="Comments on the timeline" className="contents">
			{clusters.map((group) => (
				<MarkerButton
					key={group.markers[0]?.id}
					group={group}
					selected={
						selectedMarkerId !== null && group.markers.some((marker) => marker.id === selectedMarkerId)
					}
					frameRate={frameRate}
					withHours={withHours}
					onPick={onPick}
					onPeek={onPeek}
				/>
			))}
		</ul>
	);
});

/* Memoised too: the selection moving (the playhead's thread changing as a
   video plays) re-renders the two markers it moved between, not all of them. */
const MarkerButton = memo(function MarkerButton({
	group,
	selected,
	frameRate,
	withHours,
	onPick,
	onPeek,
}: {
	group: Cluster;
	selected: boolean;
	frameRate: number | null;
	withHours: boolean;
	onPick: (id: string) => void;
	onPeek: (group: Cluster | null) => void;
}) {
	const [first] = group.markers;
	if (!first) return null;
	const count = group.markers.length;
	const open = group.markers.some((marker) => marker.tone === "open");
	const annotated = group.markers.some((marker) => marker.annotated);
	const faded = group.markers.every((marker) => marker.faded);
	const ink = open ? "bg-foreground" : "bg-faint-foreground";
	return (
		<li className="contents">
			<Button
				variant="text"
				size={null}
				aria-label={markerLabel(group, frameRate, withHours)}
				aria-pressed={selected}
				data-slot="timeline-marker"
				/* A player that follows the playhead paints data-following on
				   the marker holding its thread (video/review-following.tsx). */
				data-marker-ids={group.markers.map((marker) => marker.id).join(" ")}
				className={cn(
					"group/marker absolute top-1.5 grid size-4 -translate-1/2 place-items-center rounded-full focus-visible:outline-offset-0",
					faded && "opacity-50",
				)}
				style={{ left: `${group.position * 100}%` }}
				onClick={() => onPick(first.id)}
				onPointerEnter={(event) => {
					if (event.pointerType === "mouse") onPeek(group);
				}}
				onPointerLeave={() => onPeek(null)}
				onFocus={(event) => {
					if (event.currentTarget.matches(":focus-visible")) onPeek(group);
				}}
				onBlur={() => onPeek(null)}
			>
				{count > 1 ? (
					<span
						className={cn(
							"grid size-4 place-items-center rounded-full font-medium text-micro text-background tabular-nums",
							ink,
							"group-data-following/marker:ring-2 group-data-following/marker:ring-focus-ring",
							selected && "ring-2 ring-focus-ring",
						)}
					>
						{count > 9 ? "9+" : count}
					</span>
				) : annotated ? (
					<span
						className={cn(
							"grid size-2.5 place-items-center rounded-full border border-current",
							open ? "text-foreground" : "text-faint-foreground",
							"group-data-following/marker:size-3 group-data-following/marker:ring-2 group-data-following/marker:ring-focus-ring",
							selected && "size-3 ring-2 ring-focus-ring",
						)}
					>
						<span className={cn("size-1 rounded-full", ink)} />
					</span>
				) : (
					<span
						className={cn(
							"block size-2 rounded-full group-data-following/marker:size-3 group-data-following/marker:ring-2 group-data-following/marker:ring-focus-ring",
							ink,
							selected && "size-3 ring-2 ring-focus-ring",
						)}
					/>
				)}
			</Button>
		</li>
	);
});

function MarkerCard({
	group,
	storyboard,
	frameRate,
	withHours,
	style,
}: {
	group: Cluster;
	storyboard: Storyboard | undefined;
	frameRate: number | null;
	withHours: boolean;
	style: CSSProperties;
}) {
	const shown = group.markers.slice(0, 3);
	return (
		<div
			aria-hidden
			data-slot="marker-card"
			className="pointer-events-none absolute bottom-full mb-2 flex origin-bottom flex-col gap-2 rounded-lg bg-popover p-2.5 text-popover-foreground shadow-(--elevation-2) transition-[opacity,scale] duration-(--duration-fast) ease-out starting:opacity-0 motion-safe:starting:scale-(--scale-popover)"
			style={style}
		>
			{shown.map((marker) => (
				<div key={marker.id} className="flex gap-2">
					<Avatar size={20} className="mt-0.5">
						<AvatarImage src={marker.author.avatarUrl ?? undefined} />
						<AvatarFallback>{initials(marker.author.name)}</AvatarFallback>
					</Avatar>
					<div className="flex min-w-0 flex-1 flex-col gap-0.5">
						<span className="flex items-baseline gap-1.5">
							<span className="truncate text-small font-medium">{marker.author.name}</span>
							<Timecode
								seconds={marker.time}
								frameRate={frameRate}
								withHours={withHours}
								className="text-micro text-muted-foreground"
							/>
							{marker.range ? (
								<>
									<span aria-hidden className="text-micro text-muted-foreground">
										→
									</span>
									<Timecode
										seconds={marker.range[1]}
										frameRate={frameRate}
										withHours={withHours}
										className="text-micro text-muted-foreground"
									/>
								</>
							) : null}
						</span>
						<span className="line-clamp-2 text-small text-muted-foreground">{marker.text}</span>
						{marker.annotation ? (
							<DrawingThumb storyboard={storyboard} seconds={marker.time} annotation={marker.annotation} />
						) : null}
					</div>
				</div>
			))}
			{group.markers.length > shown.length ? (
				<span className="text-mini text-muted-foreground">+{group.markers.length - shown.length} more</span>
			) : null}
		</div>
	);
}

/** A drawing on its frame, 64×36 by default: the storyboard tile with the shapes over it. */
export function DrawingThumb({
	storyboard,
	seconds,
	annotation,
	width = 64,
	height = 36,
	className,
}: {
	storyboard: Storyboard | undefined;
	seconds: number;
	annotation: Annotation;
	width?: number;
	height?: number;
	className?: string;
}) {
	return (
		<div
			className={cn(
				"relative shrink-0 overflow-clip rounded-sm bg-black outline outline-1 -outline-offset-1 outline-(--media-outline)",
				className,
			)}
			style={{ width, height }}
		>
			<StoryboardFrame
				storyboard={storyboard}
				seconds={seconds}
				width={width}
				height={height}
				className="absolute inset-0"
			/>
			<div className="absolute inset-0">
				<AnnotationView annotations={[annotation]} label="Drawing" />
			</div>
		</div>
	);
}
