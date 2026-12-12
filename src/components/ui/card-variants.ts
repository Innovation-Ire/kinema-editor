import { cva } from "class-variance-authority";

/* Share the surface with interactive cards that must remain buttons or inputs.
   A card is a raised sheet: one step lighter than the page (--card-panel)
   on the first elevation step. The default is the panel recipe; it used to
   be --card, the same grey as the pane it sat on, so a card read as an
   outline on the page rather than an object. */
export const cardSurfaceVariants = cva("rounded-xl", {
	variants: {
		variant: {
			default: "border-0 bg-card-panel shadow-[var(--shadow-card-panel)]",
			panel: "border-0 bg-card-panel shadow-[var(--shadow-card-panel)]",
			selected: "border-0 bg-card-selected shadow-[var(--shadow-card-panel)]",
		},
	},
	defaultVariants: { variant: "default" },
});
