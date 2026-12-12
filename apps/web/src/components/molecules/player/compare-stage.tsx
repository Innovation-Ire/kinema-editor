import { type KeyboardEvent, type PointerEvent, type ReactNode, useRef } from "react";
import { ArrowsLeftRightIcon } from "#/components/icons/icons.tsx";
import { Button } from "#/components/ui/button.tsx";
import { cn } from "#/lib/utils.ts";

/* Two pictures in one frame:
   - side: two equal columns with a 4px gap on black;
   - wipe: one frame, A under B, B clipped with clip-path inset from the
     left at the divider (no extra DOM per frame), and the WipeHandle;
   - toggle: one frame showing A or B; the other stays mounted (and in
     sync) but invisible, so flipping is instant.
   The labels select the timeline and comment target. Both pictures stay
   mounted in every mode, so switching mode never restarts a stream. */

export type CompareMode = "side" | "wipe" | "toggle";
export type CompareSide = "A" | "B";

function Label({
	side,
	label,
	active,
	onSelect,
	opposite = false,
}: {
	side: CompareSide;
	label: string;
	active: boolean;
	onSelect?: (name: CompareSide) => void;
	opposite?: boolean;
}) {
	const style = cn(
		"absolute top-3 z-10 flex max-w-2/5 items-center gap-2 rounded-md bg-black/70 px-2.5 py-1.5 text-mini font-medium text-white max-md:min-h-11 max-md:min-w-11",
		opposite ? "right-3" : "left-3",
	);
	if (!onSelect) return <span className={style}>{label}</span>;
	return (
		<Button
			size={null}
			variant="text"
			onClick={() => onSelect(side)}
			aria-label={`Select ${label} for playback and comments`}
			aria-pressed={active}
			className={cn(style, active ? "bg-white text-black" : "hover:bg-black/90")}
		>
			<span className="truncate">{label}</span>
		</Button>
	);
}

/** The wipe's divider: a 2px line and a draggable knob at mid-height; drag, or ←/→ (⇧ for 10%) with focus. */
export function WipeHandle({
	position,
	onChange,
	className,
}: {
	/** 0–100, from the left. */
	position: number;
	onChange: (position: number) => void;
	className?: string;
}) {
	const lineRef = useRef<HTMLDivElement>(null);
	const dragging = useRef<number | null>(null);
	const at = (clientX: number) => {
		const frame = lineRef.current?.parentElement?.getBoundingClientRect();
		if (!frame || frame.width === 0) return position;
		return Math.min(100, Math.max(0, ((clientX - frame.left) / frame.width) * 100));
	};
	const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
		if (event.button !== 0 || dragging.current !== null) return;
		event.currentTarget.setPointerCapture(event.pointerId);
		dragging.current = event.pointerId;
	};
	const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
		if (dragging.current !== event.pointerId) return;
		onChange(at(event.clientX));
	};
	const end = (event: PointerEvent<HTMLDivElement>) => {
		if (dragging.current === event.pointerId) dragging.current = null;
	};
	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		const step = event.shiftKey ? 10 : 1;
		let next: number | null = null;
		if (event.key === "ArrowLeft") next = position - step;
		else if (event.key === "ArrowRight") next = position + step;
		else if (event.key === "Home") next = 0;
		else if (event.key === "End") next = 100;
		if (next === null) return;
		event.preventDefault();
		onChange(Math.min(100, Math.max(0, next)));
	};
	return (
		<div
			ref={lineRef}
			data-slot="wipe-handle"
			className={cn("absolute inset-y-0 z-10 w-0.5 -translate-x-1/2 bg-foreground", className)}
			style={{ left: `${position}%` }}
		>
			<div
				role="slider"
				tabIndex={0}
				aria-label="Wipe divider"
				aria-valuemin={0}
				aria-valuemax={100}
				aria-valuenow={Math.round(position)}
				aria-valuetext={`${Math.round(position)}% A`}
				className="surface-button absolute top-1/2 left-1/2 grid size-8 max-md:size-11 place-items-center -translate-1/2 cursor-ew-resize touch-none rounded-full shadow-(--elevation-2) transition-[scale] duration-(--duration-fast) ease-out outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring motion-safe:active:scale-97 motion-reduce:transition-none"
				onPointerDown={onPointerDown}
				onPointerMove={onPointerMove}
				onPointerUp={end}
				onPointerCancel={end}
				onDoubleClick={() => onChange(50)}
				onKeyDown={onKeyDown}
			>
				<ArrowsLeftRightIcon className="pointer-events-none size-3.5" />
			</div>
		</div>
	);
}

export function CompareStage({
	mode,
	a,
	b,
	labelA,
	labelB,
	wipe,
	onWipe,
	showing,

	onSelect,
	note,
	className,
}: {
	mode: CompareMode;
	a: ReactNode;
	b: ReactNode;
	labelA: string;
	labelB: string;
	/** Wipe: the divider, 0–100 from the left. */
	wipe: number;
	onWipe: (position: number) => void;
	/** Toggle: which side is on screen. */
	showing: CompareSide;

	onSelect?: (side: CompareSide) => void;
	/** A chip under the labels ("A is 9:16"). */
	note?: string;
	className?: string;
}) {
	const side = mode === "side";
	return (
		<div
			data-slot="compare-stage"
			data-mode={mode}
			className={cn("relative size-full bg-black", side && "grid grid-cols-2 gap-1", className)}
		>
			<div
				data-slot="compare-a"
				className={cn(
					"relative min-w-0",
					side ? "h-full" : "absolute inset-0",
					mode === "toggle" && showing !== "A" && "invisible",
				)}
			>
				{a}
				{side ? <Label side="A" label={labelA} active={showing === "A"} onSelect={onSelect} /> : null}
			</div>
			<div
				data-slot="compare-b"
				className={cn(
					"relative min-w-0",
					side ? "h-full" : "absolute inset-0",
					mode === "toggle" && showing !== "B" && "invisible",
				)}
				style={mode === "wipe" ? { clipPath: `inset(0 0 0 ${wipe}%)` } : undefined}
			>
				{b}
				{side ? <Label side="B" label={labelB} active={showing === "B"} onSelect={onSelect} /> : null}
			</div>
			{!side ? (
				<>
					<Label side="A" label={labelA} active={showing === "A"} onSelect={onSelect} />
					<Label side="B" label={labelB} active={showing === "B"} opposite onSelect={onSelect} />
				</>
			) : null}
			{mode === "wipe" ? <WipeHandle position={wipe} onChange={onWipe} /> : null}
			{note ? (
				<span className="pointer-events-none absolute top-12 max-md:top-16 left-3 z-10 rounded-xs bg-black/60 px-1.5 py-0.5 text-micro text-white">
					{note}
				</span>
			) : null}
		</div>
	);
}
