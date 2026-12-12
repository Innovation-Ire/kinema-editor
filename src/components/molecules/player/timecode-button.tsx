import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { Button } from "#/components/ui/button.tsx";
import { Timecode } from "#/components/video/timecode.tsx";
import { cn } from "#/lib/utils.ts";
import { FALLBACK_FRAME_RATE, timecodeParts } from "#shared/timecode.ts";
import { type PlayerStore, usePlayerSelector } from "./player-store.ts";

/* The page's only clock (principle 3): the playhead and the duration in
   `font-mono text-mini tabular-nums`, the duration muted. A click cycles
   the format (SMPTE timecode, frame count, seconds) and every clock in the
   app remembers it. It carries data-playhead-timecode; the composition
   checks count exactly one. Not ready, it shows dashes and can't be
   pressed. It never animates.

   The playhead's digits are written to the DOM from a store subscription
   (only when the shown text changes), so playback doesn't re-render it. */

export type TimeFormat = "timecode" | "frames" | "seconds";

const FORMATS: readonly TimeFormat[] = ["timecode", "frames", "seconds"];
const FORMAT_NAME: Record<TimeFormat, string> = {
	timecode: "timecode",
	frames: "frames",
	seconds: "seconds",
};
const STORAGE_KEY = "kinema.time-format";
const listeners = new Set<() => void>();

function readFormat(): TimeFormat {
	if (typeof localStorage === "undefined") return "timecode";
	const stored = localStorage.getItem(STORAGE_KEY);
	return FORMATS.includes(stored as TimeFormat) ? (stored as TimeFormat) : "timecode";
}

function writeFormat(next: TimeFormat) {
	localStorage.setItem(STORAGE_KEY, next);
	for (const listener of listeners) listener();
}

export function useTimeFormat() {
	return useSyncExternalStore(
		(listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		readFormat,
		() => "timecode" as const,
	);
}

function Formatted({
	seconds,
	format,
	frameRate,
	withHours,
}: {
	seconds: number;
	format: TimeFormat;
	frameRate: number | null;
	withHours: boolean;
}) {
	if (format === "timecode")
		return <Timecode seconds={seconds} frameRate={frameRate} withHours={withHours} />;
	if (format === "frames") {
		const fps = frameRate && frameRate > 0 ? frameRate : FALLBACK_FRAME_RATE;
		return <span>{Math.floor(seconds * fps + 1e-4)}</span>;
	}
	return <span>{seconds.toFixed(2)}</span>;
}

/* The playhead's text in `format`: the clock, and the dimmed frames. */
function playheadText(seconds: number, format: TimeFormat, frameRate: number | null, withHours: boolean) {
	if (format === "timecode") {
		const { clock, frames } = timecodeParts(seconds, frameRate, withHours);
		return { main: clock, dim: `:${frames}` };
	}
	if (format === "frames") {
		const fps = frameRate && frameRate > 0 ? frameRate : FALLBACK_FRAME_RATE;
		return { main: String(Math.floor(seconds * fps + 1e-4)), dim: "" };
	}
	return { main: seconds.toFixed(2), dim: "" };
}

export function TimecodeButton({
	store,
	duration: durationOverride,
	frameRate,
	withHours,
	disabled = false,
	className,
}: {
	store: PlayerStore;
	duration?: number;
	frameRate: number | null;
	withHours: boolean;
	disabled?: boolean;
	className?: string;
}) {
	const format = useTimeFormat();
	const mainRef = useRef<HTMLSpanElement>(null);
	const dimRef = useRef<HTMLSpanElement>(null);
	const storeDuration = usePlayerSelector(store, (state) => state.duration);
	const duration = durationOverride ?? storeDuration;
	const next = FORMATS[(FORMATS.indexOf(format) + 1) % FORMATS.length] ?? "timecode";
	const dashes = withHours ? "--:--:--:--" : "--:--:--";

	useLayoutEffect(() => {
		if (disabled) return;
		let shown = "";
		const apply = () => {
			const { main, dim } = playheadText(store.get().currentTime, format, frameRate, withHours);
			if (main + dim === shown) return;
			shown = main + dim;
			if (mainRef.current) mainRef.current.textContent = main;
			if (dimRef.current) dimRef.current.textContent = dim;
		};
		apply();
		return store.subscribe(apply);
	}, [store, format, frameRate, withHours, disabled]);

	return (
		<Button
			variant="ghost"
			size="xs"
			data-playhead-timecode
			disabled={disabled}
			className={cn("gap-1.5 px-2 font-mono text-mini font-normal tabular-nums", className)}
			onClick={() => writeFormat(next)}
		>
			<span className="text-foreground">
				{disabled ? (
					dashes
				) : (
					<span className="font-mono tabular-nums">
						<span ref={mainRef} />
						<span ref={dimRef} className="opacity-55" />
					</span>
				)}
			</span>
			<span className="text-muted-foreground max-sm:hidden @max-[480px]:hidden">
				/{" "}
				{disabled || duration <= 0 ? (
					dashes
				) : (
					<Formatted seconds={duration} format={format} frameRate={frameRate} withHours={withHours} />
				)}
			</span>
			<span className="sr-only">, show as {FORMAT_NAME[next]}</span>
		</Button>
	);
}
