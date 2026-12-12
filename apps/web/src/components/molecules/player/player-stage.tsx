import { type ReactNode, type Ref, useCallback, useEffect, useRef, useState } from "react";
import { cn } from "#/lib/utils.ts";

/* The player column's frame: the picture, then the one timeline, then the
   control bar row, on the dark island (`.dark` tokens in both themes). It
   is the full-screen element, so picture, timeline and bar go full screen
   together and nothing new appears there: the same timeline and bar move
   over a bottom scrim and hide after 2 s without pointer movement while
   playing (200ms opacity), returning on any pointer move or key.

   The control bar row is a two-layer cell: the bar, and the slot the
   annotation toolbar portals into while drawing. They cross-fade (150ms
   opacity) in the same box, so drawing never covers the picture. */

const IDLE_MS = 2000;

/** Full screen for one element, following the document's state (Esc included). */
export function useFullscreen() {
	const [element, setElement] = useState<HTMLElement | null>(null);
	const [fullscreen, setFullscreen] = useState(false);
	useEffect(() => {
		const sync = () => setFullscreen(element !== null && document.fullscreenElement === element);
		document.addEventListener("fullscreenchange", sync);
		return () => document.removeEventListener("fullscreenchange", sync);
	}, [element]);
	const toggle = useCallback(() => {
		if (!element) return;
		if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
		else if (element.requestFullscreen) void element.requestFullscreen().catch(() => {});
	}, [element]);
	return { ref: setElement, element, fullscreen, toggle };
}

export function PlayerStage({
	stageRef,
	fullscreen,
	playing,
	drawing = false,
	picture,
	timeline,
	controls,
	toolbarSlotRef,
	floating,
	phone = false,
	className,
}: {
	stageRef: Ref<HTMLDivElement>;
	fullscreen: boolean;
	playing: boolean;
	drawing?: boolean;
	picture: ReactNode;
	timeline: ReactNode;
	controls: ReactNode;
	/** Where the annotation toolbar portals while drawing. */
	toolbarSlotRef?: Ref<HTMLDivElement>;
	/** Full screen: the floating composer card above the bar. */
	floating?: ReactNode;
	/** Phones: the picture keeps 16:9 instead of filling the column. */
	phone?: boolean;
	className?: string;
}) {
	const [idle, setIdle] = useState(false);
	const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const chromeRef = useRef<HTMLDivElement>(null);
	const autoHide = fullscreen && playing && !drawing && !floating;

	const wake = useCallback(() => {
		setIdle(false);
		clearTimeout(timer.current);
		if (!autoHide) return;
		timer.current = setTimeout(() => {
			// Keyboard focus inside the bar keeps it up.
			if (chromeRef.current?.querySelector(":focus-visible")) return;
			setIdle(true);
		}, IDLE_MS);
	}, [autoHide]);

	useEffect(() => {
		wake();
		return () => clearTimeout(timer.current);
	}, [wake]);

	useEffect(() => {
		if (!fullscreen) return;
		window.addEventListener("keydown", wake);
		return () => window.removeEventListener("keydown", wake);
	}, [fullscreen, wake]);

	const hidden = autoHide && idle;

	return (
		<div
			ref={stageRef}
			data-slot="player-stage"
			data-fullscreen={fullscreen || undefined}
			className={cn(
				"dark relative flex min-h-0 flex-col bg-black text-foreground",
				fullscreen && "size-full",
				hidden && "cursor-none",
				className,
			)}
			onPointerMove={fullscreen ? wake : undefined}
		>
			<div
				data-slot="player-picture"
				className={cn(
					"relative min-h-0 w-full",
					fullscreen ? "absolute inset-0" : phone ? "aspect-video shrink-0" : "flex-1",
				)}
			>
				{picture}
			</div>
			<div
				ref={chromeRef}
				data-slot="player-chrome"
				className={cn(
					"relative shrink-0",
					fullscreen &&
						"absolute inset-x-0 bottom-0 pt-20 transition-opacity duration-(--duration-base) ease-out before:pointer-events-none before:absolute before:inset-x-0 before:bottom-0 before:h-30 before:bg-(image:--player-scrim)",
					hidden && "pointer-events-none opacity-0",
				)}
			>
				{floating ? <div className="relative mb-4 flex justify-center px-4">{floating}</div> : null}
				<div className="relative">{timeline}</div>
				<div className="relative grid">
					<div
						className={cn(
							"[grid-area:1/1] min-w-0 transition-opacity duration-(--duration-fast) ease-out",
							drawing && "pointer-events-none opacity-0",
						)}
						inert={drawing || undefined}
					>
						{controls}
					</div>
					<div
						ref={toolbarSlotRef}
						data-slot="annotation-toolbar-slot"
						className={cn(
							"[grid-area:1/1] min-w-0 transition-opacity duration-(--duration-fast) ease-out",
							!drawing && "pointer-events-none opacity-0",
						)}
					/>
				</div>
			</div>
		</div>
	);
}
