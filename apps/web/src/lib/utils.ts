import type { ClassValue } from "clsx";
import { clsx } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

/* Our type scale (the eight text-<role> utilities in styles.css) is made
   of custom utilities, so tailwind-merge doesn't know they are competing
   font sizes. Register them in the font-size conflict group so
   cn("text-regular", "text-micro") collapses to the last one; otherwise
   both survive and CSS source order silently wins, e.g. a SelectTrigger
   asking for text-micro over a text-regular base renders at text-regular. */
const twMerge = extendTailwindMerge({
	extend: {
		/* The control radii on the height ladder (styles/theme.css), so
		   cn("rounded-lg", "rounded-control-sm") keeps only the last. */
		/* The spacing roles (styles/theme.css), so a caller's px-3 still
		   replaces a primitive's px-field-inline; tracking-caps likewise. */
		theme: {
			radius: ["control-sm", "control-lg", "track-touch"],
			tracking: ["caps"],
			spacing: [
				"field-inline",
				"field-block",
				"toolbar",
				"toolbar-inset",
				"page-gutter",
				"page-gutter-phone",
			],
		},
		classGroups: {
			"font-size": [
				{
					text: ["micro", "mini", "small", "regular", "large", "title3", "title2", "title1"],
				},
			],
		},
	},
});

export function cn(...inputs: ClassValue[]) {
	return twMerge(clsx(inputs));
}
