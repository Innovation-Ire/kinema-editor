import { type ReactNode, type RefObject, useEffect, useRef } from "react";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { cn } from "#/lib/utils.ts";
import { type MediaKeyHandlers, useMediaKeys } from "./media-keys.ts";

/* One grid for a place's contents: FolderTiles first, 56px tall, then MediaCards, both in the
   same auto-fill columns (240px minimum, 16px across, 24px down between
   card rows), so tiles and cards line up. No section headings: the tiles
   say what they are.

   Phones: folders become full-width rows in a list of their own, and cards
   take two columns (12px across, 16px down).

   It owns the keyboard (media-keys.ts: arrows, J/K, X, ⇧ to extend) and
   is one tab stop. `limit="row"` keeps one row of cards (home's “Needs
   your review”): the extras hide by container width, and on phones the
   row scrolls sideways at 168px a card. */

export const MEDIA_GRID_COLUMNS = "grid-cols-[repeat(auto-fill,minmax(240px,1fr))]";

/* While the page scrolls under a resting pointer, every card that passes
   under it would take and lose hover: a hit test, a restyle, three
   transitions and a repaint each frame, and its menu mounting
   (ui/deferred-mount.tsx). A 240-card folder then missed frames while scrolling. So
   the list carries data-scrolling until scrolling has been idle for
   SCROLL_IDLE_MS, and the cards take no pointer events meanwhile
   (media.css); hover comes back on the first move after. */
const SCROLL_IDLE_MS = 150;

function useScrollingFlag(ref: RefObject<HTMLElement | null>) {
	useEffect(() => {
		const root = ref.current;
		if (!root) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const onScroll = (event: Event) => {
			const scroller = event.target;
			if (scroller !== document && !(scroller instanceof Node && scroller.contains(root))) return;
			if (!root.hasAttribute("data-scrolling")) root.setAttribute("data-scrolling", "");
			clearTimeout(timer);
			timer = setTimeout(() => root.removeAttribute("data-scrolling"), SCROLL_IDLE_MS);
		};
		document.addEventListener("scroll", onScroll, { capture: true, passive: true });
		return () => {
			document.removeEventListener("scroll", onScroll, { capture: true });
			clearTimeout(timer);
			root.removeAttribute("data-scrolling");
		};
	}, [ref]);
}

export function MediaGrid({
	label,
	folders,
	children,
	limit,
	className,
	...keys
}: MediaKeyHandlers & {
	/* The list's accessible name: "Launch film". */
	label: string;
	/* FolderTiles. */
	folders?: ReactNode;
	/* MediaCards. */
	children?: ReactNode;
	limit?: "row";
	className?: string;
}) {
	const ref = useRef<HTMLDivElement>(null);
	const { onKeyDown, onFocus } = useMediaKeys(ref, keys);
	useScrollingFlag(ref);
	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: the arrow keys move focus between the links inside; the links are the controls
		<div
			ref={ref}
			data-media-list
			onKeyDown={onKeyDown}
			onFocus={onFocus}
			className={cn("flex flex-col gap-4 max-md:gap-3", limit === "row" && "@container", className)}
		>
			{folders ? (
				<ul
					aria-label="Folders"
					className={cn(
						"grid gap-x-4 gap-y-3",
						MEDIA_GRID_COLUMNS,
						"max-md:flex max-md:flex-col max-md:gap-0",
					)}
				>
					{folders}
				</ul>
			) : null}
			{children ? (
				<ul
					aria-label={label}
					data-media-cards
					data-scroll-x={limit === "row" ? "" : undefined}
					className={cn(
						"grid gap-x-4 gap-y-6",
						MEDIA_GRID_COLUMNS,
						"max-md:grid-cols-2 max-md:gap-x-3 max-md:gap-y-4",
						limit === "row" && [
							/* One row: as many cards as columns fit (240px + 16px each). */
							"@max-[495px]:[&>li:nth-child(n+2)]:hidden @max-[751px]:[&>li:nth-child(n+3)]:hidden @max-[1007px]:[&>li:nth-child(n+4)]:hidden @max-[1263px]:[&>li:nth-child(n+5)]:hidden [&>li:nth-child(n+6)]:hidden",
							/* Phones: a sideways strip instead, 168px a card. */
							"max-md:flex max-md:overflow-x-auto max-md:[scrollbar-width:none] max-md:[&>li]:flex! max-md:[&>li]:w-42 max-md:[&>li]:shrink-0",
						],
					)}
				>
					{children}
				</ul>
			) : null}
		</div>
	);
}

/* The grid's loading state: tiles and cards in their exact geometry. */
export function MediaGridSkeleton({ folders = 0, cards = 8 }: { folders?: number; cards?: number }) {
	return (
		<div aria-hidden className="flex flex-col gap-4 max-md:gap-3">
			{folders > 0 ? (
				<div
					className={cn(
						"grid gap-x-4 gap-y-3",
						MEDIA_GRID_COLUMNS,
						"max-md:flex max-md:flex-col max-md:gap-1",
					)}
				>
					{Array.from({ length: folders }, (_, index) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: static placeholders
						<Skeleton key={index} className="h-14 max-md:h-10" />
					))}
				</div>
			) : null}
			{cards > 0 ? (
				<div
					className={cn(
						"grid gap-x-4 gap-y-6",
						MEDIA_GRID_COLUMNS,
						"max-md:grid-cols-2 max-md:gap-x-3 max-md:gap-y-4",
					)}
				>
					{Array.from({ length: cards }, (_, index) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: static placeholders
						<div key={index} className="flex flex-col gap-2">
							<Skeleton className="aspect-video" />
							<Skeleton className="h-3.5 w-3/4 rounded-sm" />
							<Skeleton className="h-3 w-1/2 rounded-sm" />
						</div>
					))}
				</div>
			) : null}
		</div>
	);
}
