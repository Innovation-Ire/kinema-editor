import type * as React from "react";

import { cn } from "#/lib/utils.ts";

/* Control-height ladder shared with Button, SelectTrigger and InputGroup:
   sm 32 / default 36 / lg 40, radius (h - 12) / 2 = 10 / 12 / 14.
   Inside a control, chips sit on the well − 8 rung (24 / 28 / 32): InputGroup
   keys, menu rows, toast actions. `visualSize` (not `size`, which is the
   native character-width attribute) picks the rung; a caller's own `h-*`
   still wins through cn. */
const INPUT_HEIGHT = {
	sm: "h-8 rounded-control-sm",
	default: "h-9",
	lg: "h-10 rounded-control-lg",
} as const;

/* The field surface: the segmented control's recessed track (bg-inset,
   --shadow-inset). No border at rest, under the pointer or in focus (no field edges, no focus borders); the caret shows focus. The ring
   slot stays transparent so an invalid field can still draw its destructive
   edge (aria-invalid:inset-ring). It overrides surface-well's well shadow. */
const FIELD_EDGE = "bg-inset shadow-(--shadow-inset) inset-ring inset-ring-transparent";

/* Focus draws nothing on the track: no outline, ring or border. Forced
   colours, which drop the track's fill and shadow, keep the system's focus
   outline so the field can still be found. */
const FIELD_FOCUS =
	"outline-none forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-[Highlight]";

/* Read-only fields keep the track but drop its inset shadow, a flat surface
   step instead of a recess, so they read as a value slot you can copy from,
   not a field you can edit. */
const FIELD_READ_ONLY = "[&[readonly]]:cursor-default [&[readonly]]:shadow-none";

/* The same look for controls with no native `readonly` (selects), keyed on
   aria-readonly, which Base UI's Select sets from `readOnly`. Their caret
   hides with `in-aria-readonly:hidden`, as a read-only value opens nothing. */
const FIELD_ARIA_READ_ONLY = "aria-readonly:cursor-default aria-readonly:shadow-none";

/* type="file": the browser's file button becomes a small raised key (the
   secondary key's face and drop, 28px, mini type) inset 4px in the field,
   and the "No file chosen" status reads muted, like a placeholder. */
const FILE_FIELD =
	"[&[type=file]]:pl-1 [&[type=file]]:text-muted-foreground [&[type=file]]:leading-7 file:mr-3 file:inline-flex file:h-7 file:items-center file:rounded-md file:border-0 file:bg-card-selected file:px-2.5 file:text-mini file:font-medium file:text-foreground file:shadow-(--elevation-1) file:transition-[background-color,box-shadow] file:duration-(--duration-fast) file:ease-out hover:file:bg-(--secondary-key-hover) hover:file:shadow-(--shadow-key-hover)";

/* `variant="inline"` drops the well, edge, padding, radius and height, and
   inherits the type around it: for an inline title or note editor, or a
   search field inside a container that is itself the field. Like every
   field it draws no focus edge. Type and
   ink are inherited through the preflight (`font: inherit`). */
const INLINE_FIELD =
	"w-full min-w-0 bg-transparent p-0 outline-none placeholder:text-placeholder disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50";

function Input({
	className,
	type,
	visualSize = "default",
	variant = "default",
	...props
}: React.ComponentProps<"input"> & {
	visualSize?: keyof typeof INPUT_HEIGHT;
	variant?: "default" | "inline";
}) {
	if (variant === "inline") {
		return (
			<input
				type={type}
				data-slot="input"
				data-variant="inline"
				className={cn(INLINE_FIELD, className)}
				{...props}
			/>
		);
	}
	return (
		<input
			type={type}
			data-slot="input"
			data-size={visualSize}
			className={cn(
				/* The recessed field (FIELD_EDGE paints its surface). */
				"surface-well w-full min-w-0 rounded-lg px-field-inline text-regular selection:bg-selection placeholder:text-placeholder disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50",
				INPUT_HEIGHT[visualSize],
				FILE_FIELD,
				FIELD_EDGE,
				FIELD_FOCUS,
				FIELD_READ_ONLY,
				"aria-invalid:inset-ring aria-invalid:inset-ring-destructive",
				className,
			)}
			{...props}
		/>
	);
}

export { INLINE_FIELD, FIELD_ARIA_READ_ONLY, FIELD_EDGE, FIELD_FOCUS, FIELD_READ_ONLY, Input };
