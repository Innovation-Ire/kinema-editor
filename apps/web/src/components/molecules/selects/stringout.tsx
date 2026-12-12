import { Link } from "@tanstack/react-router";
import { type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import { DotsSixVerticalIcon, DotsThreeIcon, VideoCameraIcon } from "#/components/icons/icons.tsx";
import { type MediaKeyHandlers, useMediaKeys } from "#/components/molecules/media/media-keys.ts";
import { Button } from "#/components/ui/button.tsx";
import { Checkbox } from "#/components/ui/checkbox.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "#/components/ui/dropdown-menu.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { useFrameAt } from "#/lib/queries/selects.ts";
import { cn } from "#/lib/utils.ts";
import type { SelectColor } from "#shared/schemas/selects.ts";

/* Selects and stringouts: the
   RangeRow every list of ranges draws (the Selects page, a stringout's
   track). A stringout plays through the player molecules
   (stringouts/stringout-player.tsx), its ranges as the timeline's ticks.

   RangeRow is a two-line list row (52px): a thumbnail at the in-point, the
   select's name over its clip, tags and note, then the range in mono
   timecode, its length, and ⋯. The name is the row's link (stretched over
   it) to the video at the in-point. The check and ⋯ show on hover, focus,
   touch and selection; their slots are reserved so nothing shifts. In a
   stringout the leading slot is the place number, and a drag handle on
   hover. Rows join MediaGrid's keyboard model (molecules/media/media-keys):
   wrap them in RangeList. */

/* ---- Label colours ----------------------------------------------------- */

/* NLE clip colours (exports carry them), so literal hues rather than
   theme roles: the same select is "green" in Resolve and here. */
export const SELECT_COLOR_SWATCH: Record<SelectColor, string> = {
	red: "bg-red-500",
	orange: "bg-orange-500",
	yellow: "bg-yellow-400",
	green: "bg-green-500",
	cyan: "bg-cyan-400",
	blue: "bg-blue-500",
	purple: "bg-purple-500",
	pink: "bg-pink-400",
};

export const SELECT_COLOR_LABEL: Record<SelectColor, string> = {
	red: "Red",
	orange: "Orange",
	yellow: "Yellow",
	green: "Green",
	cyan: "Cyan",
	blue: "Blue",
	purple: "Purple",
	pink: "Pink",
};

/** An 8px dot in the label colour; a hollow ring for none. */
export function SelectColorDot({ color, className }: { color: SelectColor | null; className?: string }) {
	return (
		<span
			role="img"
			aria-label={color ? `${SELECT_COLOR_LABEL[color]} label` : "No label"}
			className={cn(
				"inline-block size-2 shrink-0 rounded-full",
				color ? SELECT_COLOR_SWATCH[color] : "ring-1 ring-border ring-inset",
				className,
			)}
		/>
	);
}

/* ---- Thumbnail at the in-point ----------------------------------------- */

function useNear<T extends Element>(): [RefObject<T | null>, boolean] {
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
			{ rootMargin: "300px" },
		);
		observer.observe(element);
		return () => observer.disconnect();
	}, [near]);
	return [ref, near];
}

/** The frame at `t`, filling a 16:9 box; the camera glyph until it loads. */
export function RangeThumb({
	videoId,
	t,
	width = 160,
	src,
	className,
}: {
	videoId: string;
	t: number;
	/* The still's pixel width (2× the box for sharpness). */
	width?: number;
	/* A known URL (kitchen specimens); skips the fetch. */
	src?: string | null;
	className?: string;
}) {
	const [ref, near] = useNear<HTMLSpanElement>();
	const frame = useFrameAt(videoId, t, width, near && src === undefined);
	const url = src === undefined ? frame.data : src;
	const [loaded, setLoaded] = useState<string | null>(null);
	return (
		<span
			ref={ref}
			className={cn(
				"relative block aspect-video overflow-clip rounded-sm bg-muted outline-1 -outline-offset-1 outline-(--media-outline)",
				className,
			)}
		>
			<span aria-hidden className="absolute inset-0 grid place-items-center text-faint-foreground">
				<VideoCameraIcon className="size-4" />
			</span>
			{url ? (
				<img
					src={url}
					alt=""
					decoding="async"
					draggable={false}
					onLoad={() => setLoaded(url)}
					className={cn(
						"absolute inset-0 size-full object-cover transition-opacity duration-(--duration-fast) ease-out",
						loaded === url ? "opacity-100" : "opacity-0",
					)}
				/>
			) : null}
		</span>
	);
}

/* ---- RangeRow ---------------------------------------------------------- */

export type RangeRowData = {
	id: string;
	videoId: string;
	start: number;
	durationSeconds: number;
	startTimecode: string;
	endTimecode: string;
	name: string;
	note: string | null;
	tags: readonly string[];
	color: SelectColor | null;
};

/* Leading slot · thumbnail · name and detail · range · length · ⋯. The
   range and length columns drop when the list is narrower than 672px (a
   container query: the list may be a page or a side column), and the
   second line carries the range instead. */
const ROW_GRID =
	"grid grid-cols-[24px_64px_minmax(0,1fr)_28px] items-center gap-x-3 px-3 @2xl:grid-cols-[24px_64px_minmax(0,1fr)_216px_56px_28px] max-md:px-0";

const ROW_SURFACE =
	"group/row relative h-13 rounded-md transition-colors duration-(--duration-fast) ease-out hover:bg-state-hover has-[[data-media-focus]:focus-visible]:outline-2 has-[[data-media-focus]:focus-visible]:-outline-offset-2 has-[[data-media-focus]:focus-visible]:outline-focus-ring";

const REVEAL =
	"opacity-0 transition-opacity duration-(--duration-fast) ease-out group-hover/row:opacity-100 group-focus-within/row:opacity-100 pointer-coarse:opacity-100";

/** "6.5 s", "1 m 12 s": a range's length, to the tenth under a minute. */
export function formatRangeLength(seconds: number) {
	if (seconds < 60) return `${(Math.round(seconds * 10) / 10).toFixed(seconds < 10 ? 1 : 0)} s`;
	const minutes = Math.floor(seconds / 60);
	const rest = Math.round(seconds % 60);
	return rest === 0 ? `${minutes} m` : `${minutes} m ${rest} s`;
}

export type RangeRowReorder = {
	/* Reorder by dragging the row (the handle shows on hover). */
	draggable: boolean;
	onDragStart: (event: React.DragEvent<HTMLLIElement>) => void;
	onDragOver: (event: React.DragEvent<HTMLLIElement>) => void;
	onDrop: (event: React.DragEvent<HTMLLIElement>) => void;
	onDragEnd: () => void;
	/* Where a drop would land, drawn as a 2px line on that edge. */
	dropEdge: "before" | "after" | null;
	dragging: boolean;
};

export function RangeRow({
	range,
	clipTitle,
	href,
	place,
	note,
	selectable = false,
	selected = false,
	selecting = false,
	onSelect,
	menu,
	reorder,
	playing = false,
	thumbSrc,
}: {
	range: RangeRowData;
	/* The clip the range is on; null when unknown. */
	clipTitle: string | null;
	/* The video at the in-point: /t/…/v/:id?t=in. */
	href: string;
	/* A stringout's 1-based place, drawn in the leading slot. */
	place?: number;
	/* A stringout place's own note; defaults to the select's. */
	note?: string | null;
	selectable?: boolean;
	selected?: boolean;
	/* Something in the list is selected: checks stay visible. */
	selecting?: boolean;
	onSelect?: (id: string, extend: boolean) => void;
	/* DropdownMenuItems for ⋯. */
	menu?: ReactNode;
	reorder?: RangeRowReorder;
	/* The range the stringout player is on. */
	playing?: boolean;
	thumbSrc?: string | null;
}) {
	const shownNote = note === undefined ? range.note : note;
	const rangeText = `${range.startTimecode} → ${range.endTimecode}`;
	const detail = [clipTitle, shownNote ? `“${shownNote}”` : null].filter(Boolean).join(" · ");

	let leading: ReactNode = <span />;
	if (selectable) {
		leading = (
			<span
				className={cn(
					"relative z-10 flex",
					selected || selecting ? "opacity-100" : REVEAL,
					!selected && !selecting && "max-md:hidden",
				)}
			>
				<Checkbox
					checked={selected}
					tabIndex={-1}
					aria-label={`Select ${range.name}`}
					onCheckedChange={(_checked, details) =>
						onSelect?.(
							range.id,
							Boolean(details.event && "shiftKey" in details.event && details.event.shiftKey),
						)
					}
				/>
			</span>
		);
	} else if (place !== undefined) {
		leading = (
			<span className="relative flex size-6 items-center justify-center">
				<span
					className={cn(
						"text-mini text-muted-foreground tabular-nums",
						reorder?.draggable && "group-hover/row:opacity-0 pointer-coarse:opacity-100",
						playing && "font-semibold text-foreground",
					)}
				>
					{place}
				</span>
				{reorder?.draggable ? (
					<DotsSixVerticalIcon
						aria-hidden
						className="absolute size-4 cursor-grab text-muted-foreground opacity-0 group-hover/row:opacity-100 pointer-coarse:hidden"
					/>
				) : null}
			</span>
		);
	}

	return (
		<li
			data-media-item
			data-media-id={range.id}
			data-selected={selected || undefined}
			data-playing={playing || undefined}
			draggable={reorder?.draggable || undefined}
			onDragStart={reorder?.onDragStart}
			onDragOver={reorder?.onDragOver}
			onDrop={reorder?.onDrop}
			onDragEnd={reorder?.onDragEnd}
			className={cn(
				ROW_GRID,
				ROW_SURFACE,
				/* Phones have no hover to reveal a check: its slot appears once
				   a selection has started. */
				selectable && !selecting && "max-md:grid-cols-[64px_minmax(0,1fr)_28px]",
				(selected || playing) && "bg-state-selected hover:bg-state-selected",
				reorder?.dragging && "opacity-50",
				reorder?.dropEdge &&
					"after:pointer-events-none after:absolute after:inset-x-3 after:h-0.5 after:rounded-full after:bg-focus-ring",
				reorder?.dropEdge === "before" && "after:-top-px",
				reorder?.dropEdge === "after" && "after:-bottom-px",
			)}
		>
			{leading}
			<RangeThumb videoId={range.videoId} t={range.start} src={thumbSrc} className="w-16" />
			<span className="flex min-w-0 flex-col gap-0.5">
				<span className="flex min-w-0 items-center gap-2">
					<SelectColorDot color={range.color} className={cn(!range.color && "hidden")} />
					<Link
						to={href}
						data-media-focus
						draggable={false}
						title={range.name}
						onClick={(event) => {
							if (!selectable || !onSelect) return;
							if (event.metaKey || event.ctrlKey || event.shiftKey) {
								event.preventDefault();
								onSelect(range.id, event.shiftKey);
							}
						}}
						className="block min-w-0 truncate text-regular font-medium text-foreground outline-none after:absolute after:inset-0 after:rounded-md"
					>
						{range.name}
					</Link>
				</span>
				<span className="flex min-w-0 items-center gap-1.5 text-mini text-muted-foreground">
					<span className="shrink-0 font-mono tabular-nums @2xl:hidden">{rangeText}</span>
					{range.tags.length > 0 ? (
						<span className="flex shrink-0 items-center gap-1 @max-2xl:hidden">
							{range.tags.slice(0, 3).map((tag) => (
								<span key={tag} className="rounded-xs bg-muted px-1.5 text-foreground">
									{tag}
								</span>
							))}
							{range.tags.length > 3 ? <span>+{range.tags.length - 3}</span> : null}
						</span>
					) : null}
					{detail ? (
						<>
							<span aria-hidden className="@2xl:hidden">
								·
							</span>
							<span className="min-w-0 truncate">{detail}</span>
						</>
					) : null}
				</span>
			</span>
			<span className="truncate font-mono text-mini text-muted-foreground tabular-nums @max-2xl:hidden">
				{rangeText}
			</span>
			<span className="text-right text-regular text-muted-foreground tabular-nums @max-2xl:hidden">
				{formatRangeLength(range.durationSeconds)}
			</span>
			<span className="relative z-10 flex justify-end">
				{menu ? (
					<DropdownMenu>
						<DropdownMenuTrigger
							render={
								<Button
									variant="ghost"
									size="icon-xs"
									data-media-secondary
									aria-label={`More for ${range.name}`}
									className={cn(REVEAL, "data-popup-open:opacity-100 max-md:size-10")}
								/>
							}
						>
							<DotsThreeIcon weight="bold" />
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end" className="min-w-52">
							{menu}
						</DropdownMenuContent>
					</DropdownMenu>
				) : null}
			</span>
		</li>
	);
}

/**
 * The list around RangeRows: one tab stop, ↑↓ or J/K move between rows,
 * Enter opens, X selects (molecules/media/media-keys). `onKeyDown` runs
 * first, for keys the page adds (a stringout's ⌥↑/⌥↓).
 */
export function RangeList({
	label,
	children,
	onKeyDown,
	className,
	...handlers
}: MediaKeyHandlers & {
	label: string;
	children: ReactNode;
	onKeyDown?: (event: React.KeyboardEvent<HTMLUListElement>) => void;
	className?: string;
}) {
	const ref = useRef<HTMLUListElement>(null);
	const keys = useMediaKeys(ref, handlers);
	return (
		<ul
			ref={ref}
			data-media-list
			aria-label={label}
			onKeyDown={(event) => {
				onKeyDown?.(event);
				keys.onKeyDown(event);
			}}
			onFocus={keys.onFocus}
			className={cn("@container flex flex-col", className)}
		>
			{children}
		</ul>
	);
}

/** Rows in RangeRow's geometry while a list loads. */
export function RangeRowSkeleton({ rows = 6 }: { rows?: number }) {
	return (
		<ul aria-hidden className="@container flex flex-col">
			{Array.from({ length: rows }, (_, index) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: static placeholders
				<li key={index} className={cn(ROW_GRID, "h-13")}>
					<span />
					<Skeleton className="aspect-video w-16 rounded-sm" />
					<span className="flex flex-col gap-1.5">
						<Skeleton className="h-3.5 w-40" />
						<Skeleton className="h-3 w-24" />
					</span>
					<Skeleton className="h-3 w-36 @max-2xl:hidden" />
					<Skeleton className="ml-auto h-3.5 w-10 @max-2xl:hidden" />
					<span />
				</li>
			))}
		</ul>
	);
}
