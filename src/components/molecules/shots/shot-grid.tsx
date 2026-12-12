import { Link } from "@tanstack/react-router";
import { type ReactNode, useRef, useState } from "react";
import { DotsThreeIcon, UserIcon, VideoCameraIcon } from "#/components/icons/icons.tsx";
import { RemovableChip } from "#/components/kit/removable-chip.tsx";
import { useMediaKeys } from "#/components/molecules/media/media-keys.ts";
import { Button } from "#/components/ui/button.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "#/components/ui/dropdown-menu.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { cn } from "#/lib/utils.ts";

/* The contact sheet (feature-surfaces.md, “Shot index and contact sheet”):
   one tile per detected shot. Built for the contact sheet page (stream E)
   and meant for the video page's Shots tab too (stream B3): one ShotGrid,
   two homes.

   A ShotTile is the still at the shot's indexed frame (16:9, rounded-lg,
   the media outline), the in timecode in mono under it with the length,
   then the people tagged (removable chips) and the tags; suggested auto
   tags follow in muted ink, marked as suggestions. The still is the tile's
   link (to the video at the shot's start); ⋯ holds “Tag people…” and
   “Edit tags…”. Hover paints the surface 8px past the content, as media
   cards do; the current shot (while playing) is bg-state-selected.

   The grid is one tab stop with MediaGrid's keys (arrows, J/K, Home/End,
   Enter opens). Density: s 160px, m 220px, l 320px columns. */

export type ShotDensity = "s" | "m" | "l";

const COLUMNS: Record<ShotDensity, string> = {
	s: "grid-cols-[repeat(auto-fill,minmax(160px,1fr))]",
	m: "grid-cols-[repeat(auto-fill,minmax(220px,1fr))]",
	l: "grid-cols-[repeat(auto-fill,minmax(320px,1fr))]",
};

export type ShotTileData = {
	id: string;
	start: number;
	end: number;
	thumbnailUrl: string | null;
	tags: readonly string[];
	people: readonly string[];
	autoTags: readonly string[];
};

export function ShotGrid({
	label,
	density = "m",
	children,
	className,
}: {
	label: string;
	density?: ShotDensity;
	children: ReactNode;
	className?: string;
}) {
	const ref = useRef<HTMLUListElement>(null);
	const keys = useMediaKeys(ref, {});
	return (
		<ul
			ref={ref}
			data-media-list
			aria-label={label}
			onKeyDown={keys.onKeyDown}
			onFocus={keys.onFocus}
			className={cn(
				"grid gap-x-4 gap-y-6 max-md:grid-cols-2 max-md:gap-x-3 max-md:gap-y-4",
				COLUMNS[density],
				className,
			)}
		>
			{children}
		</ul>
	);
}

/** “4.2 s”: a shot's length. */
function shotLength(seconds: number) {
	return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)} s`;
}

export function ShotTile({
	shot,
	timecode,
	href,
	current = false,
	menu,
	onRemovePerson,
	onRemoveTag,
}: {
	shot: ShotTileData;
	/* The in point, formatted by the page (it knows the frame rate). */
	timecode: string;
	href: string;
	/* The shot under the playhead. */
	current?: boolean;
	/* DropdownMenuItems for ⋯. */
	menu?: ReactNode;
	onRemovePerson?: (name: string) => void;
	onRemoveTag?: (tag: string) => void;
}) {
	const [loaded, setLoaded] = useState(false);
	const suggestions = shot.autoTags.filter(
		(tag) => !shot.tags.some((own) => own.toLowerCase() === tag.toLowerCase()),
	);
	return (
		<li
			data-media-item
			data-media-id={shot.id}
			className={cn(
				"group/tile relative -m-2 flex min-w-0 flex-col gap-2 rounded-xl p-2 transition-colors duration-(--duration-fast) ease-out hover:bg-state-hover has-[[data-media-focus]:focus-visible]:outline-2 has-[[data-media-focus]:focus-visible]:outline-focus-ring",
				current && "bg-state-selected hover:bg-state-selected",
			)}
		>
			<Link
				to={href}
				data-media-focus
				draggable={false}
				aria-label={`Shot at ${timecode}`}
				className="relative block aspect-video overflow-clip rounded-lg bg-muted outline-1 -outline-offset-1 outline-(--media-outline) focus-visible:outline-none"
			>
				<span aria-hidden className="absolute inset-0 grid place-items-center text-faint-foreground">
					<VideoCameraIcon className="size-6" />
				</span>
				{shot.thumbnailUrl ? (
					<img
						src={shot.thumbnailUrl}
						alt=""
						decoding="async"
						loading="lazy"
						draggable={false}
						onLoad={() => setLoaded(true)}
						className={cn(
							"absolute inset-0 size-full object-cover transition-opacity duration-(--duration-fast) ease-out",
							loaded ? "opacity-100" : "opacity-0",
						)}
					/>
				) : null}
			</Link>
			<div className="flex min-w-0 items-center gap-2">
				<span className="font-mono text-micro text-foreground tabular-nums">{timecode}</span>
				<span className="text-micro text-muted-foreground tabular-nums">
					{shotLength(shot.end - shot.start)}
				</span>
				{menu ? (
					<DropdownMenu>
						<DropdownMenuTrigger
							render={
								<Button
									variant="ghost"
									size="icon-xs"
									data-media-secondary
									aria-label={`More for the shot at ${timecode}`}
									className="relative z-10 -my-1 ml-auto opacity-0 group-hover/tile:opacity-100 group-focus-within/tile:opacity-100 data-popup-open:opacity-100 pointer-coarse:opacity-100 max-md:size-10 max-md:opacity-100"
								/>
							}
						>
							<DotsThreeIcon weight="bold" />
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end" className="min-w-48">
							{menu}
						</DropdownMenuContent>
					</DropdownMenu>
				) : null}
			</div>
			{shot.people.length > 0 || shot.tags.length > 0 ? (
				<ul aria-label="Tags" className="flex flex-wrap gap-1">
					{shot.people.map((person) =>
						onRemovePerson ? (
							<RemovableChip
								key={`person:${person}`}
								render={<li />}
								icon={<UserIcon />}
								removeLabel={`Untag ${person}`}
								onRemove={() => onRemovePerson(person)}
							>
								{person}
							</RemovableChip>
						) : (
							<li key={`person:${person}`} className={STATIC_CHIP}>
								<UserIcon aria-hidden className="size-3 text-muted-foreground" />
								{person}
							</li>
						),
					)}
					{shot.tags.map((tag) =>
						onRemoveTag ? (
							<RemovableChip
								key={`tag:${tag}`}
								render={<li />}
								removeLabel={`Remove tag ${tag}`}
								onRemove={() => onRemoveTag(tag)}
							>
								{tag}
							</RemovableChip>
						) : (
							<li key={`tag:${tag}`} className={STATIC_CHIP}>
								{tag}
							</li>
						),
					)}
				</ul>
			) : null}
			{suggestions.length > 0 ? (
				<p
					className="truncate text-mini text-muted-foreground"
					title={`Suggested: ${suggestions.join(", ")}`}
				>
					<span className="sr-only">Suggested tags: </span>
					{suggestions.slice(0, 4).join(" · ")}
				</p>
			) : null}
		</li>
	);
}

const STATIC_CHIP = "flex h-6 items-center gap-1 rounded-sm bg-control px-2 text-mini text-foreground";

/** Tiles in ShotGrid's geometry while the shots load. */
export function ShotGridSkeleton({ density = "m", count = 12 }: { density?: ShotDensity; count?: number }) {
	return (
		<div
			aria-hidden
			className={cn("grid gap-x-4 gap-y-6 max-md:grid-cols-2 max-md:gap-x-3", COLUMNS[density])}
		>
			{Array.from({ length: count }, (_, index) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: static placeholders
				<div key={index} className="flex flex-col gap-2">
					<Skeleton className="aspect-video w-full rounded-lg" />
					<Skeleton className="h-3 w-24" />
				</div>
			))}
		</div>
	);
}
