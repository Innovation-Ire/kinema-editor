import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { cn } from "#/lib/utils.ts";
import { Highlight, type Hit, HitChip, hitClock } from "./hit-chip.tsx";
import { HitStrip } from "./hit-strip.tsx";

/* One video in the search results: the best hit's frame as a 160×90 thumbnail with its
   timecode, the title with the match in font-medium and the folder path
   beside it, a HitStrip across the row, then up to three HitChips and
   "+4 more".

   - The title is the row's link (its ::after covers the row) and opens the
     best hit; the chips sit above it and open their own moment.
   - Rest: no chrome. Hover paints bg-state-hover on a surface 8px past the
     content; keyboard focus rings the same surface.
   - Phones: a 112px thumbnail, and the chips scroll sideways in their own
     row instead of wrapping.
   - Keyboard: the page's list moves between rows (data-result-row) and →
     steps into a row's chips (data-hit-chip). */

export function SearchResultRow({
	title,
	path,
	href,
	thumbnail,
	duration,
	hits,
	query,
	maxChips = 3,
}: {
	title: string;
	/* The folder trail, "Helios / Launch film"; null at the top level. */
	path: string | null;
	/* The best hit, or the video itself when only its name matched. */
	href: string;
	/* The picture: a moment's still, or the video's poster. */
	thumbnail: ReactNode;
	duration: number | null;
	/* Best first. */
	hits: readonly Hit[];
	query: string;
	maxChips?: number;
}) {
	const best = hits[0];
	const shown = hits.slice(0, maxChips);
	const more = hits.length - shown.length;
	return (
		<li
			data-result-item
			className="group/result relative -mx-2 flex min-w-0 gap-4 rounded-xl p-2 transition-colors duration-(--duration-fast) ease-out hover:bg-state-hover has-[[data-result-row]:focus-visible]:outline-2 has-[[data-result-row]:focus-visible]:outline-focus-ring max-md:gap-3"
		>
			<div className="relative aspect-video w-40 shrink-0 self-start overflow-clip rounded-lg bg-muted outline-1 -outline-offset-1 outline-(--media-outline) max-md:w-28">
				{thumbnail}
				{best ? (
					<span className="absolute right-1.5 bottom-1.5 inline-flex h-4.5 items-center rounded-xs bg-black/60 px-1.5 font-mono text-micro font-medium text-white tabular-nums">
						{hitClock(best.t)}
					</span>
				) : null}
			</div>
			<div className="flex min-w-0 flex-1 flex-col gap-2 py-0.5">
				<div className="flex min-w-0 items-baseline gap-3 max-md:flex-col max-md:gap-0.5">
					<Link
						to={href}
						data-result-row
						title={title}
						className="min-w-0 shrink truncate text-regular text-foreground outline-none after:absolute after:inset-0 after:rounded-xl"
					>
						<Highlight text={title} query={query} />
					</Link>
					{path ? (
						<span className="min-w-0 flex-1 truncate text-mini text-muted-foreground md:text-right">
							{path}
						</span>
					) : null}
				</div>
				{hits.length > 0 ? (
					<>
						<HitStrip duration={duration} hits={hits} />
						<div
							data-scroll-x
							className={cn(
								"flex min-w-0 flex-wrap items-center gap-toolbar",
								"max-md:-mx-1 max-md:flex-nowrap max-md:overflow-x-auto max-md:px-1 max-md:[scrollbar-width:none]",
							)}
						>
							{shown.map((hit) => (
								<HitChip key={hit.id} hit={hit} query={query} />
							))}
							{more > 0 ? (
								<span className="shrink-0 text-mini text-muted-foreground tabular-nums">+{more} more</span>
							) : null}
						</div>
					</>
				) : null}
			</div>
		</li>
	);
}
