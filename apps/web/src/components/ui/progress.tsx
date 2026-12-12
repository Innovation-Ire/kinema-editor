import { Progress as ProgressPrimitive } from "@base-ui/react/progress";
import type * as React from "react";

import { cn } from "#/lib/utils.ts";

/* The slider's recessed track (6px, round ends, bg-inset with the inset
   shadow) with the neutral --primary-key fill: a readout, not a control, so
   never the brand. Meter draws the same track. The fill always spans the track and a clip-path
   uncovers the determinate share (Base UI's inline width % is overridden),
   so value changes ease on the compositor without animating width, and
   the clip's own rounding keeps the leading end round at any value.
   `value` omitted or null renders the indeterminate sweep. */
function Progress({
	className,
	value = null,
	min = 0,
	max = 100,
	...props
}: React.ComponentProps<typeof ProgressPrimitive.Root>) {
	const share =
		value == null || max <= min ? null : Math.min(100, Math.max(0, ((value - min) / (max - min)) * 100));
	return (
		<ProgressPrimitive.Root
			data-slot="progress"
			value={value}
			min={min}
			max={max}
			className={cn("w-full", className)}
			{...props}
		>
			<ProgressPrimitive.Track
				data-slot="progress-track"
				className="h-1.5 w-full overflow-clip rounded-full bg-inset shadow-(--shadow-inset)"
			>
				<ProgressPrimitive.Indicator
					data-slot="progress-indicator"
					className={cn(
						/* The clip eases between values so progress reads as
						   motion, not a snap; the switch's settle curve keeps it
						   in-family. */
						"rounded-full transition-[clip-path] duration-(--duration-slow) ease-settle motion-reduce:transition-none",
						value == null && "progress-indeterminate w-full",
					)}
					style={{
						background: "var(--primary-key)",
						/* Base UI inlines height: inherit; the fill sizes to the track. */
						height: "100%",
						...(share == null
							? null
							: {
									width: "100%",
									clipPath: `inset(0 ${100 - share}% 0 0 round 9999px)`,
								}),
					}}
				/>
			</ProgressPrimitive.Track>
		</ProgressPrimitive.Root>
	);
}

export { Progress };
