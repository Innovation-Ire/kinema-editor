import { cva } from "class-variance-authority";

/* The recessed track of ui/toggle-group's segmented control, shared with
   the ui/tabs list. */

export type SegmentedSize = "sm" | "md" | "lg";
export type SegmentedStretch = "full" | "mobile";

export const segmentedTrackVariants = cva(
	/* One disabled value (50%) for the whole control, thumb included. */
	"relative inline-flex w-fit items-center bg-segment-track shadow-(--shadow-inset) data-disabled:opacity-50",
	{
		variants: {
			size: {
				sm: "min-h-6 rounded-sm p-0.5 [--corner-child-radius:var(--radius-xs)]",
				md: "min-h-8 rounded-control-sm p-0.5 [--corner-child-radius:var(--radius-md)]",
				lg: "min-h-9 rounded-lg p-toolbar-inset [--corner-child-radius:calc(var(--radius-lg)-4px)]",
			},
			stretch: {
				none: "",
				full: "flex w-full",
				mobile:
					"max-md:flex max-md:min-h-11 max-md:w-full max-md:rounded-track-touch max-md:p-toolbar-inset max-md:[--corner-child-radius:var(--radius-lg)]",
			},
		},
		defaultVariants: { size: "lg", stretch: "none" },
	},
);
