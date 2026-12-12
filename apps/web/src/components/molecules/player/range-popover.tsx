import { ArrowsClockwiseIcon, ChatCircleTextIcon, XIcon } from "#/components/icons/icons.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Separator } from "#/components/ui/separator.tsx";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import { cn } from "#/lib/utils.ts";

/* Floats above an in/out selection on the timeline:
   loop the span (a toggle:
   on plays it from its start, over and over; off lets it play out and
   stop), comment on it (C), or clear it (Esc). The player's own play key
   stays the one way to play. Ghost xs keys on a rounded popover surface.
   Stream E adds "Save as select" and "Export clip…" through `children`. */
export function RangePopover({
	onComment,
	onClear,
	loop = false,
	onLoopChange,
	commentDisabled = false,
	className,
	children,
}: {
	onComment: () => void;
	onClear: () => void;
	/** The span is playing on a loop. */
	loop?: boolean;
	onLoopChange?: (loop: boolean) => void;
	commentDisabled?: boolean;
	className?: string;
	children?: React.ReactNode;
}) {
	return (
		<div
			role="toolbar"
			aria-label="Span"
			data-slot="range-popover"
			className={cn(
				"flex items-center gap-0.5 rounded-lg bg-popover p-1 text-popover-foreground shadow-(--elevation-2)",
				className,
			)}
		>
			{onLoopChange ? (
				<>
					<KeyTooltip label={loop ? "Stop looping" : "Play the span on a loop"}>
						<Button
							variant="ghost"
							size="xs"
							aria-pressed={loop}
							className="aria-pressed:bg-state-selected aria-pressed:text-foreground"
							onClick={() => onLoopChange(!loop)}
						>
							<ArrowsClockwiseIcon />
							Loop
						</Button>
					</KeyTooltip>
					<Separator orientation="vertical" className="mx-0.5 h-4" />
				</>
			) : null}
			<KeyTooltip label="Comment on the span" shortcut="C">
				<Button variant="ghost" size="xs" disabled={commentDisabled} onClick={onComment}>
					<ChatCircleTextIcon />
					Comment
				</Button>
			</KeyTooltip>
			{children}
			<KeyTooltip label="Clear the span" shortcut="Esc">
				<Button variant="ghost" size="icon-xs" aria-label="Clear the span" onClick={onClear}>
					<XIcon />
				</Button>
			</KeyTooltip>
		</div>
	);
}
