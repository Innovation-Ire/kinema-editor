import { ArrowRightIcon, XIcon } from "#/components/icons/icons.tsx";
import { Button } from "#/components/ui/button.tsx";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import { Timecode } from "#/components/video/timecode.tsx";
import { cn } from "#/lib/utils.ts";
import { formatTimecode } from "#shared/timecode.ts";
import type { TimeSpan } from "../player/player-store.ts";

/* A comment's anchor in the composer: "00:12:11" or "00:12:11 → 00:14:02" in mono micro on a
   24px muted chip. Click seeks there. It is the comment's anchor, not a
   clock: it follows the playhead only while the composer is empty and
   unfocused, then holds.

   A held frame offers "Set end": the span runs from the anchor to the
   playhead, so a span comment is "click the field, play to the end of the
   moment, Set end". Until the playhead is past the start the key explains
   what to do instead of doing nothing. ✕ lets go: a span drops its end
   (the comment stays on the start), a held frame goes back to following
   the playhead. */
export function AnchorChip({
	seconds,
	range = null,
	frameRate,
	withHours,
	onSeek,
	onRelease,
	onSetEnd,
	endReady = true,
	className,
}: {
	seconds: number;
	range?: TimeSpan | null;
	frameRate: number | null;
	withHours: boolean;
	onSeek?: (seconds: number) => void;
	/** Shown only while the anchor is held or a range. */
	onRelease?: () => void;
	/** Shown while the anchor is a held frame: make it a span ending at the playhead. */
	onSetEnd?: () => void;
	/** The playhead is past the start, so "Set end" has somewhere to go. */
	endReady?: boolean;
	className?: string;
}) {
	const label = range
		? `${formatTimecode(range[0], frameRate, withHours)} to ${formatTimecode(range[1], frameRate, withHours)}`
		: formatTimecode(seconds, frameRate, withHours);
	return (
		<span
			data-slot="anchor-chip"
			data-range={range ? "" : undefined}
			className={cn(
				"inline-flex h-6 shrink-0 items-center rounded-sm bg-muted text-foreground data-range:bg-info/15",
				className,
			)}
		>
			<Button
				type="button"
				variant="text"
				size={null}
				aria-label={`Anchored at ${label}, go there`}
				className="h-6 gap-1 rounded-sm px-1.5 font-mono text-micro font-normal tabular-nums hover:bg-state-hover"
				onClick={() => onSeek?.(range ? range[0] : seconds)}
			>
				<Timecode seconds={range ? range[0] : seconds} frameRate={frameRate} withHours={withHours} />
				{range ? (
					<>
						<ArrowRightIcon aria-hidden className="size-3 text-muted-foreground" />
						<Timecode seconds={range[1]} frameRate={frameRate} withHours={withHours} />
					</>
				) : null}
			</Button>
			{onSetEnd && !range ? (
				<KeyTooltip
					label={endReady ? "Set the end at the playhead" : "Play or scrub past the start, then set the end"}
				>
					<Button
						type="button"
						variant="ghost"
						size={null}
						aria-disabled={endReady ? undefined : true}
						className="h-6 gap-0.5 rounded-sm px-1.5 text-mini text-muted-foreground hover:text-foreground aria-disabled:opacity-50 aria-disabled:hover:bg-transparent aria-disabled:hover:text-muted-foreground"
						/* Keeps focus in the comment field, so the held anchor stays held. */
						onMouseDown={(event) => event.preventDefault()}
						onClick={() => {
							if (endReady) onSetEnd();
						}}
					>
						<ArrowRightIcon aria-hidden className="size-3" />
						Set end
					</Button>
				</KeyTooltip>
			) : null}
			{onRelease ? (
				<Button
					type="button"
					variant="ghost"
					size="icon-2xs"
					aria-label={range ? "Remove the end of the span" : "Follow the playhead"}
					className="mr-0.5"
					onClick={onRelease}
				>
					<XIcon />
				</Button>
			) : null}
		</span>
	);
}
