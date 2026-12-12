import { type ComponentProps, Fragment } from "react";

import { cn } from "#/lib/utils.ts";

/* Kbd: one key, drawn minimally. No face at all: a transparent key outlined
   by a hairline edge, with muted micro type, no rim, drop or dome. The edge
   comes from the foreground at low alpha, so the same key reads on the
   page, a card, a popover, a selected row, a tooltip and in dark mode
   without per-context variants. The global `kbd` rule (styles/base.css) draws the same key, so
   a bare <kbd> in prose matches.

   Sizes sit on the height ladder with r = (h - 12) / 2:
   - default: 20px, 4px corners (shortcut lists, the command palette, menus);
   - sm: 16px, 2px corners (inside tooltips and dense rows).

   Tones:
   - outline (default): the hairline edge on no face, as above;
   - filled: a grey face and no edge, for a key that badges something it
     sits on (a window tab's ⌘1–9 while ⌘ is held). The face is the
     selected wash, so it reads grey on a selected or hovered row too. */
const KBD_CLASS =
	"inline-flex shrink-0 items-center justify-center font-sans text-micro font-medium leading-none text-secondary-foreground tabular-nums";

function Kbd({
	className,
	size = "default",
	tone = "outline",
	...props
}: ComponentProps<"kbd"> & {
	size?: "default" | "sm";
	tone?: "outline" | "filled";
}) {
	return (
		<kbd
			data-slot="kbd"
			data-size={size}
			data-tone={tone}
			className={cn(
				KBD_CLASS,
				tone === "filled" ? "bg-state-selected shadow-none" : "bg-transparent shadow-(--shadow-kbd-edge)",
				size === "sm" ? "h-4 min-w-4 rounded-(--corner-radius-micro) px-1" : "h-5 min-w-5 rounded-xs px-1.25",
				className,
			)}
			{...props}
		/>
	);
}

/* A shortcut drawn as keys. A chord (`keys`) renders adjacent keys
   (⌘ K); a sequence (`sequence`) reads "G then T". */
function ShortcutKeys({
	keys,
	sequence,
	size,
	className,
}: {
	keys?: readonly string[];
	sequence?: readonly string[];
	size?: "default" | "sm";
	className?: string;
}) {
	/* A sequence can repeat a key ("G then G"), so each step is keyed by the
	   keys up to and including it. */
	const steps = sequence?.map((key, position) => ({
		key,
		id: sequence.slice(0, position + 1).join(" "),
		first: position === 0,
	}));
	return (
		<span data-slot="shortcut-keys" className={cn("inline-flex shrink-0 items-center gap-1", className)}>
			{keys?.map((key) => (
				<Kbd key={key} size={size}>
					{key}
				</Kbd>
			))}
			{steps?.map((step) => (
				<Fragment key={step.id}>
					{step.first ? null : <span className="text-mini text-muted-foreground">then</span>}
					<Kbd size={size}>{step.key}</Kbd>
				</Fragment>
			))}
		</span>
	);
}

export { Kbd, ShortcutKeys };
