import { useQuery } from "@tanstack/react-query";
import { type CSSProperties, createContext } from "react";
import { Timecode } from "#/components/video/timecode.tsx";
import { localThumbnailUrl } from "#/lib/queries/videos.ts";
import { cn } from "#/lib/utils.ts";

/* Frames from Mux's storyboard: one sprite of thumbnails and a WebVTT file
   mapping time spans to tiles (`<url>#xywh=x,y,w,h`). The URL is the
   player's (`muxStoryboardUrl`, lib/queries/videos.ts, the one Mux Player
   built), signed with the session's storyboard token. The cues are fetched
   once per URL and cached; the sprite is one image the browser caches.

   StoryboardFrame draws the tile for a time into any box (the timeline's
   hover preview, a comment's drawing thumbnail). StoryboardPreview is the
   timeline's 160×90 hover frame with the timecode under it: no animation,
   it follows the pointer. */

export type StoryboardCue = {
	start: number;
	end: number;
	url: string;
	x: number;
	y: number;
	w: number;
	h: number;
};
export type Storyboard = { cues: readonly StoryboardCue[]; localThumbnail?: string };

/** The playing video's storyboard for comment rows. A context rather than a
 * prop so its late arrival re-renders only the drawing thumbnails that read
 * it, not every memoized row in a long comment list. */
export const StoryboardContext = createContext<Storyboard | undefined>(undefined);

function parseVttTime(text: string) {
	const parts = text.trim().split(":").map(Number);
	if (parts.some((part) => Number.isNaN(part))) return null;
	return parts.reduce((total, part) => total * 60 + part, 0);
}

export function parseStoryboardVtt(text: string, base: string): StoryboardCue[] {
	const cues: StoryboardCue[] = [];
	const blocks = text.replace(/\r/g, "").split(/\n\n+/);
	for (const block of blocks) {
		const lines = block.split("\n").filter(Boolean);
		const timing = lines.findIndex((line) => line.includes("-->"));
		const target = lines[timing + 1];
		if (timing === -1 || !target) continue;
		const [from = "", to = ""] = (lines[timing] ?? "").split("-->");
		const start = parseVttTime(from);
		const end = parseVttTime(to.trim().split(/\s/)[0] ?? "");
		const [address = "", fragment = ""] = target.split("#xywh=");
		const box = fragment.split(",").map(Number);
		if (start === null || end === null || box.length !== 4 || box.some(Number.isNaN)) continue;
		const [x = 0, y = 0, w = 0, h = 0] = box;
		cues.push({ start, end, url: new URL(address, base).toString(), x, y, w, h });
	}
	return cues;
}

export function useStoryboard(url: string | null | undefined) {
	return useQuery({
		queryKey: ["storyboard", url],
		enabled: Boolean(url),
		staleTime: Number.POSITIVE_INFINITY,
		queryFn: async ({ signal }): Promise<Storyboard> => {
			if (url?.startsWith("/api/")) return { cues: [], localThumbnail: url };
			const response = await fetch(url as string, { signal });
			if (!response.ok) throw new Error(`Storyboard ${response.status}`);
			return { cues: parseStoryboardVtt(await response.text(), url as string) };
		},
	}).data;
}

function cueAt(storyboard: Storyboard, seconds: number) {
	const { cues } = storyboard;
	let low = 0;
	let high = cues.length - 1;
	while (low <= high) {
		const middle = (low + high) >> 1;
		const cue = cues[middle];
		if (!cue) break;
		if (seconds < cue.start) high = middle - 1;
		else if (seconds >= cue.end) low = middle + 1;
		else return cue;
	}
	return cues.at(seconds <= 0 ? 0 : -1) ?? null;
}

/** The storyboard tile for `seconds`, contained in a `width`×`height` box. */
export function StoryboardFrame({
	storyboard,
	seconds,
	width,
	height,
	className,
}: {
	storyboard: Storyboard | undefined;
	seconds: number;
	width: number;
	height: number;
	className?: string;
}) {
	const cue = storyboard ? cueAt(storyboard, seconds) : null;
	const scale = cue ? Math.min(width / cue.w, height / cue.h) : 1;
	return (
		<div
			className={cn("relative overflow-clip bg-black", className)}
			style={{ width, height }}
			data-slot="storyboard-frame"
		>
			{storyboard?.localThumbnail ? (
				<img
					alt=""
					src={localThumbnailUrl(storyboard.localThumbnail, seconds, width * 2)}
					className="size-full object-contain"
				/>
			) : cue ? (
				<div
					aria-hidden
					className="absolute top-1/2 left-1/2 origin-center"
					style={{
						width: cue.w,
						height: cue.h,
						backgroundImage: `url("${cue.url}")`,
						backgroundPosition: `-${cue.x}px -${cue.y}px`,
						backgroundRepeat: "no-repeat",
						transform: `translate(-50%, -50%) scale(${scale})`,
					}}
				/>
			) : null}
		</div>
	);
}

export const STORYBOARD_PREVIEW = { width: 160, height: 90 } as const;

export function StoryboardPreview({
	storyboard,
	seconds,
	frameRate,
	withHours,
	hint,
	className,
	style,
}: {
	storyboard: Storyboard | undefined;
	seconds: number;
	frameRate: number | null;
	withHours: boolean;
	/** After the timecode: what a drag here does. */
	hint?: string;
	className?: string;
	style?: CSSProperties;
}) {
	return (
		<div
			aria-hidden
			data-slot="storyboard-preview"
			className={cn("pointer-events-none flex flex-col items-center gap-1", className)}
			style={style}
		>
			{storyboard && (storyboard.localThumbnail || storyboard.cues.length > 0) ? (
				<StoryboardFrame
					storyboard={storyboard}
					seconds={seconds}
					width={STORYBOARD_PREVIEW.width}
					height={STORYBOARD_PREVIEW.height}
					className="rounded-md shadow-(--elevation-2) outline outline-1 -outline-offset-1 outline-(--media-outline)"
				/>
			) : null}
			<span className="rounded-xs bg-popover px-1.5 font-mono text-micro whitespace-nowrap text-popover-foreground tabular-nums shadow-(--shadow-tip)">
				<Timecode seconds={seconds} frameRate={frameRate} withHours={withHours} />
				{hint ? <span className="font-sans text-muted-foreground"> · {hint}</span> : null}
			</span>
		</div>
	);
}
