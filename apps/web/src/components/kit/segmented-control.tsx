import type { CSSProperties, ReactNode } from "react";

import { ToggleGroup, ToggleGroupItem } from "#/components/ui/toggle-group.tsx";
import { cn } from "#/lib/utils.ts";

/* Single-choice segmented control from the settings redesigns: ui/toggle-group
   (the one segmented track, sliding thumb, ladder and keyboard model) with a
   single-value, options-driven API:
   - value is a single V (or null for "no tier selected", e.g. a legacy custom
     permission) instead of an array;
   - pressing the active segment never clears the selection;
   - segments can be individually disabled (Write on a read-only resource);
   - segmentWidth gives every segment one fixed width. */

export type SegmentedOption<V extends string> = {
	value: V;
	label: ReactNode;
	disabled?: boolean;
};

const BARE_TRACK = "gap-1 bg-transparent p-0 shadow-none [&>[data-slot=toggle-group-thumb]]:shadow-none";

export function SegmentedControl<V extends string>({
	value,
	onValueChange,
	options,
	size = "md",
	segmentWidth,
	stretch,
	look = "track",
	disabled = false,
	className,
	"aria-label": ariaLabel,
}: {
	value: V | null;
	onValueChange: (value: V) => void;
	options: readonly SegmentedOption<V>[];
	/* md: 32 track / 28 segments; sm: 24 / 20. */
	size?: "sm" | "md";
	/* Fixed px width per segment so stacked controls line up (60 for
	   None/Read/Write, 84 for longer labels). Omit to size to content. */
	segmentWidth?: number;
	/* "mobile": below md the track fills its row and the segments share it
	   equally at 36px in a 44px track (Paper "Mobile · API keys" access
	   rows).
	   "full": at every width the track fills its row and the segments share
	   it equally at 28px in a 36px track, whatever the size (dialog type
	   pickers, e.g. Send feedback). */
	stretch?: "mobile" | "full";
	look?: "track" | "bare";
	disabled?: boolean;
	className?: string;
	"aria-label": string;
}) {
	/* The fixed width rides a custom property (not an inline width) so the
	   mobile stretch can release it. */
	const trackStyle: CSSProperties | undefined =
		segmentWidth !== undefined ? ({ "--segment-width": `${segmentWidth}px` } as CSSProperties) : undefined;
	return (
		<ToggleGroup<V>
			data-slot="segmented-control"
			aria-label={ariaLabel}
			size={stretch === "full" ? "lg" : size}
			stretch={stretch}
			value={value === null ? [] : [value]}
			onValueChange={(next) => {
				/* Base UI reports [] when the pressed segment is clicked again;
				   a segmented control always keeps its choice. */
				const picked = next.find((entry) => entry !== value);
				if (picked !== undefined) onValueChange(picked);
			}}
			disabled={disabled}
			style={trackStyle}
			className={cn("shrink-0", look === "bare" && BARE_TRACK, className)}
		>
			{options.map((option) => (
				<ToggleGroupItem<V>
					key={option.value}
					value={option.value}
					disabled={option.disabled}
					data-slot="segmented-control-item"
					className={segmentWidth === undefined ? undefined : "w-(--segment-width) px-0"}
				>
					{option.label}
				</ToggleGroupItem>
			))}
		</ToggleGroup>
	);
}
