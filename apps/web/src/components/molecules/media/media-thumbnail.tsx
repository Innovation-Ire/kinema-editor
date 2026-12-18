import { useEffect, useRef, useState } from "react";
import { VideoCameraIcon } from "#/components/icons/icons.tsx";
import { usePhoto } from "#/lib/queries/photos.ts";
import { usePlaybackSession } from "#/lib/queries/playback.ts";
import { localThumbnailUrl, muxThumbnailUrl } from "#/lib/queries/videos.ts";
import { cn } from "#/lib/utils.ts";
import type { PlaybackSession, Video } from "#shared/contract.ts";
import { isPhoto } from "#shared/photos.ts";

/* A video's poster frame, filling its box. The signed playback session
   (and so the thumbnail token) is fetched only once the box scrolls near
   the viewport, and only for videos Mux has finished; until then it shows
   the camera glyph on the muted fill.

   `scrub`: under a mouse, hovering scrubs Mux's storyboard by pointer x
   (MediaCard's hover state). The cue list loads on the first hover and is
   cached per playback id. It follows the pointer instantly, with no
   transition; touch never scrubs. */

/** True once the element has come within `rootMargin` of the viewport; stays true. */
function useNearViewport<T extends Element>(rootMargin = "300px") {
	const ref = useRef<T>(null);
	const [near, setNear] = useState(false);
	useEffect(() => {
		const element = ref.current;
		if (!element || near) return;
		if (typeof IntersectionObserver === "undefined") {
			setNear(true);
			return;
		}
		const observer = new IntersectionObserver(
			(entries) => {
				if (entries.some((entry) => entry.isIntersecting)) {
					setNear(true);
					observer.disconnect();
				}
			},
			{ rootMargin },
		);
		observer.observe(element);
		return () => observer.disconnect();
	}, [near, rootMargin]);
	return { ref, near };
}

type StoryboardTile = { start: number; x: number; y: number; w: number; h: number };
type Storyboard = { image: string; tiles: StoryboardTile[]; duration: number };

const storyboards = new Map<string, Promise<Storyboard | null>>();

function seconds(stamp: string) {
	return stamp
		.split(":")
		.map(Number)
		.reduce((total, part) => total * 60 + part, 0);
}

/* Mux's storyboard VTT: one cue per tile, "<sprite url>#xywh=x,y,w,h". */
function loadStoryboard(session: PlaybackSession): Promise<Storyboard | null> {
	if (session.provider === "local") return Promise.resolve(null);
	const cached = storyboards.get(session.playbackId);
	if (cached) return cached;
	const url = `https://image.mux.com/${session.playbackId}/storyboard.vtt?token=${encodeURIComponent(session.storyboardToken)}`;
	const pending = fetch(url)
		.then((response) => (response.ok ? response.text() : Promise.reject(new Error(String(response.status)))))
		.then((text) => {
			const tiles: StoryboardTile[] = [];
			let image = "";
			let duration = 0;
			for (const cue of text.split(/\r?\n\r?\n+/)) {
				const match = cue.match(/([\d:.]+)\s+-->\s+([\d:.]+)[^\n]*\r?\n(\S+)/);
				if (!match?.[1] || !match[2] || !match[3]) continue;
				const [src, hash] = match[3].split("#xywh=");
				const box = hash?.split(",").map(Number);
				if (!src || box?.length !== 4) continue;
				image ||= src;
				const [x = 0, y = 0, w = 0, h = 0] = box;
				tiles.push({ start: seconds(match[1]), x, y, w, h });
				duration = Math.max(duration, seconds(match[2]));
			}
			return tiles.length > 0 && image ? { image, tiles, duration } : null;
		})
		.catch(() => null);
	storyboards.set(session.playbackId, pending);
	return pending;
}

function useStoryboard(session: PlaybackSession | undefined, wanted: boolean) {
	const [board, setBoard] = useState<Storyboard | null>(null);
	useEffect(() => {
		if (!wanted || !session) return;
		let live = true;
		void loadStoryboard(session).then((loaded) => {
			if (live) setBoard(loaded);
		});
		return () => {
			live = false;
		};
	}, [session, wanted]);
	return board;
}

export function MediaThumbnail({
	video,
	scrub = false,
	className,
}: {
	video: Pick<Video, "id" | "status"> & Partial<Pick<Video, "codec" | "durationSeconds">>;
	scrub?: boolean;
	className?: string;
}) {
	const { ref, near } = useNearViewport<HTMLDivElement>();
	const ready = video.status === "ready";
	const photo = isPhoto(video.codec);
	const still = usePhoto(video.id, ready && near && photo);
	const { data: session } = usePlaybackSession(video.id, "1080p", ready && near && !photo);
	const src = photo ? (still.data?.url ?? null) : ready && session ? muxThumbnailUrl(session) : null;
	const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
	const [failedSrc, setFailedSrc] = useState<string | null>(null);
	const showImage = src !== null && failedSrc !== src;

	const [hover, setHover] = useState<{ fraction: number; width: number } | null>(null);
	const board = useStoryboard(session, scrub && ready && hover !== null);
	const tile = board && hover ? tileAt(board, hover.fraction * board.duration) : null;

	const track = (event: React.PointerEvent<HTMLDivElement>) => {
		if (event.pointerType !== "mouse") return;
		const rect = event.currentTarget.getBoundingClientRect();
		setHover({
			fraction: Math.min(0.999, Math.max(0, (event.clientX - rect.left) / rect.width)),
			width: rect.width,
		});
	};

	return (
		<div
			ref={ref}
			onPointerEnter={scrub && ready ? track : undefined}
			onPointerMove={scrub && ready ? track : undefined}
			onPointerLeave={scrub && ready ? () => setHover(null) : undefined}
			className={cn("relative size-full overflow-clip bg-muted", className)}
		>
			<div aria-hidden className="absolute inset-0 grid place-items-center text-faint-foreground">
				<VideoCameraIcon className="size-6" />
			</div>
			{showImage ? (
				<img
					src={src}
					alt=""
					decoding="async"
					draggable={false}
					onLoad={() => setLoadedSrc(src)}
					onError={() => setFailedSrc(src)}
					className={cn(
						"absolute inset-0 size-full object-cover transition-opacity duration-(--duration-fast) ease-out",
						loadedSrc === src ? "opacity-100" : "opacity-0",
					)}
				/>
			) : null}
			{session?.provider === "local" && hover && video.durationSeconds ? (
				<img
					alt=""
					src={localThumbnailUrl(session.thumbnailUrl, hover.fraction * video.durationSeconds)}
					className="pointer-events-none absolute inset-0 size-full object-cover"
				/>
			) : board && tile && hover ? (
				/* The tile at its own size, scaled to the box's width from the
				   top-left corner: no need to know the sprite's size. */
				<div
					aria-hidden
					className="pointer-events-none absolute top-0 left-0 origin-top-left bg-no-repeat"
					style={{
						width: tile.w,
						height: tile.h,
						backgroundImage: `url("${board.image}")`,
						backgroundPosition: `${-tile.x}px ${-tile.y}px`,
						scale: tile.w > 0 ? `${hover.width / tile.w}` : undefined,
					}}
				/>
			) : null}
		</div>
	);
}

function tileAt(board: Storyboard, at: number) {
	let current = board.tiles[0] ?? null;
	for (const candidate of board.tiles) {
		if (candidate.start > at) break;
		current = candidate;
	}
	return current;
}
