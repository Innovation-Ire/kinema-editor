import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import type * as React from "react";

import { FIELD_EDGE } from "#/components/ui/input.tsx";
import { cn } from "#/lib/utils.ts";

/* Sheet slotted input (see /demos/components → Input: prefix / suffix /
   copy / stepper / with button). The recessed well becomes the container
   and the text input goes transparent inside it, so affix chips and action
   buttons sit *within* the field's border rather than beside it.

   Anatomy:
     <InputGroup>              32/36/40px well, 4px vertical / 5px horizontal
                               padding (13px text inset, like Input); no edge
                               at rest, on hover or in focus
       <InputGroupAddon>       prefix/suffix chip (https://, USD)
       <InputGroupInput>       borderless input that fills remaining space
       <InputGroupButton>      trailing action (copy, submit)
       <InputGroupStepper>     fused -/+ pair
     <InputGroupTrigger>       the whole well as one button: a value changed
                               through a dialog (email), its trailing glyph
                               (a pencil) drawn where a key would sit

   `attached` fuses the group's trailing edge with a following button, the
   sheet's "with button" variant, by squaring the right corners. `size` puts
   the group on the same sm 32 / default 36 / lg 40 rungs as Input. */
function InputGroup({
	className,
	attached,
	size = "default",
	...props
}: React.ComponentProps<"div"> & {
	attached?: boolean;
	size?: "sm" | "default" | "lg";
}) {
	return (
		<div
			data-slot="input-group"
			data-size={size}
			data-attached={attached ? "true" : undefined}
			className={cn(inputGroupClass, attached && "rounded-r-(--corner-radius-micro)", className)}
			{...props}
		/>
	);
}

const inputGroupClass = cn(
	/* On the control ladder with 4px vertical padding: addons and keys
				   both sit at well − 8 (24 / 28 / 32). The well publishes its
				   radius minus that inset as --corner-child-radius (12 − 4 = 8,
				   10 − 4 = 6 at sm, 14 − 4 = 10 at lg), so addons, keys and the
				   stepper stay concentric on every rung. Focus and
				   invalid key off the input itself, so a focused copy button
				   doesn't ring the whole well. Keys sit the toolbar inset (4px)
				   from the top and bottom; the 5px side inset plus the input's
				   px-2 puts typed text on the field inset (13px), like Input. */
	"group/input-group surface-well flex h-9 min-w-0 items-center gap-1 rounded-lg px-1.25 py-toolbar-inset [--corner-child-radius:calc(var(--radius-lg)-var(--spacing-toolbar-inset))] data-[size=lg]:h-10 data-[size=lg]:rounded-control-lg data-[size=lg]:[--corner-child-radius:calc(var(--radius-control-lg)-var(--spacing-toolbar-inset))] data-[size=sm]:h-8 data-[size=sm]:rounded-control-sm data-[size=sm]:[--corner-child-radius:calc(var(--radius-control-sm)-var(--spacing-toolbar-inset))]",
	FIELD_EDGE,
	/* Like Input: no border under the pointer or while the input is
				   focused; the background never changes. Forced colours keep
				   the system's focus outline. */
	"forced-colors:has-[[data-slot=input-group-input]:focus-visible]:outline-2 forced-colors:has-[[data-slot=input-group-input]:focus-visible]:outline-[Highlight]",
	/* The well has no border, so invalid recolours the edge ring
				   (as Input does), at a full 1px. */
	"has-[[aria-invalid=true]]:inset-ring has-[[aria-invalid=true]]:inset-ring-destructive",
	/* Disabled dims the whole control (well, affixes, keys) once, at
				   the shared 50%; read-only flattens the well like a read-only Input. */
	"has-[[data-slot=input-group-input]:disabled]:cursor-not-allowed has-[[data-slot=input-group-input]:disabled]:opacity-50",
	"has-[[data-slot=input-group-input][readonly]]:shadow-none",
);

/* The whole well as one button, for a value that changes through a dialog
   rather than in place (email: confirm, re-auth). Anywhere on the well
   opens it; the trailing glyph sits in a key's slot but is only drawing,
   so the well keeps a field's look and, as a button, its keyboard focus
   border. */
function InputGroupTrigger({
	className,
	size = "default",
	icon,
	children,
	...props
}: React.ComponentProps<"button"> & {
	size?: "sm" | "default" | "lg";
	icon: React.ReactNode;
}) {
	return (
		<button
			type="button"
			data-slot="input-group"
			data-size={size}
			className={cn(
				inputGroupClass,
				"text-left outline-none focus-visible:inset-ring-focus-ring disabled:cursor-not-allowed disabled:opacity-50",
				className,
			)}
			{...props}
		>
			<span className="min-w-0 flex-1 truncate px-2 text-regular text-foreground">{children}</span>
			<span
				aria-hidden
				className="grid size-7 shrink-0 place-items-center text-secondary-foreground transition-colors duration-(--duration-fast) ease-out group-hover/input-group:text-foreground group-focus-visible/input-group:text-foreground group-data-[size=lg]/input-group:size-8 group-data-[size=sm]/input-group:size-6 [&_svg]:size-3.5 group-data-[size=sm]/input-group:[&_svg]:size-3"
			>
				{icon}
			</span>
		</button>
	);
}

/* The borderless input. It carries no surface of its own — the group owns
   the well — and no focus ring, as no field draws one. */
function InputGroupInput({ className, ...props }: React.ComponentProps<"input">) {
	return (
		<input
			data-slot="input-group-input"
			className={cn(
				"h-full w-full min-w-0 bg-transparent px-2 py-0 text-regular outline-none placeholder:text-placeholder disabled:cursor-not-allowed [[data-slot=input-group-addon]+&]:pl-0 has-[+[data-slot=input-group-addon]]:pr-0",
				className,
			)}
			{...props}
		/>
	);
}

/* Static affix ("https://", "USD", a search glyph): flat text in the muted
   ink (a step above the placeholder, a step under the value), so it reads
   as part of the value's frame and never as a key. A text affix sits flush
   to the value (the input drops its inset and the group's gap is taken
   back), so "https://" and the host read as one address; an icon keeps the
   gap. */
function InputGroupAddon({ className, ...props }: React.ComponentProps<"span">) {
	return (
		<span
			data-slot="input-group-addon"
			className={cn(
				"flex h-full shrink-0 items-center px-2 py-0 text-regular leading-none text-muted-foreground select-none first:pr-0 last:pl-0 first:not-has-[svg]:-mr-1 last:not-has-[svg]:-ml-1",
				/* An icon-only addon is square, the same size as the group's
				   icon keys (InputGroupButton), with the glyph centred. */
				"has-[>svg:only-child]:aspect-square has-[>svg:only-child]:justify-center has-[>svg:only-child]:px-0 [&>svg:not([class*='size-'])]:size-3.5 group-data-[size=sm]/input-group:[&>svg:not([class*='size-'])]:size-3",
				className,
			)}
			{...props}
		/>
	);
}

/* Trailing action inside the well. Polymorphic via `render` so a call site
   can pass its own element while keeping the chip geometry. */
function InputGroupButton({ className, render, ...props }: useRender.ComponentProps<"button">) {
	return useRender({
		defaultTagName: "button",
		render,
		props: mergeProps<"button">(
			{
				"data-slot": "input-group-button",
				type: "button",
				className: cn(
					"grid size-7 shrink-0 place-items-center enabled:active:bg-state-press enabled:active:duration-0 group-data-[size=lg]/input-group:size-8 group-data-[size=sm]/input-group:size-6 rounded-concentric p-0 text-secondary-foreground transition-colors duration-(--duration-fast) ease-out hover:text-foreground focus-visible:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5 group-data-[size=sm]/input-group:[&_svg:not([class*='size-'])]:size-3",
					className,
				),
			} as React.ComponentProps<"button">,
			props,
		),
	});
}

/* Fused decrement/increment pair with the sheet's 1px corner seam; the
   outer corners take the well's --corner-child-radius, so they stay
   concentric with it (8px in the 12px default well at a 4px inset). */
function InputGroupStepper({
	onDecrement,
	onIncrement,
	decrementLabel = "Decrease",
	incrementLabel = "Increase",
	disabled,
	className,
	children,
}: {
	onDecrement: () => void;
	onIncrement: () => void;
	decrementLabel?: string;
	incrementLabel?: string;
	disabled?: boolean;
	className?: string;
	/* [decrement, increment] glyphs — carets or math signs per the sheet. */
	children: [React.ReactNode, React.ReactNode];
}) {
	const button =
		"surface-button flex items-center justify-center self-stretch px-1.5 py-0 enabled:active:bg-state-press enabled:active:duration-0 text-secondary-foreground shadow-(--shadow-chip-inset) transition-[background-color] duration-(--duration-fast) ease-out hover:bg-chip-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0";
	return (
		<span
			data-slot="input-group-stepper"
			className={cn("flex shrink-0 items-stretch self-stretch", className)}
		>
			<button
				type="button"
				aria-label={decrementLabel}
				disabled={disabled}
				onClick={onDecrement}
				className={cn(button, "rounded-l-(--corner-child-radius) rounded-r-(--corner-radius-micro)")}
			>
				{children[0]}
			</button>
			<button
				type="button"
				aria-label={incrementLabel}
				disabled={disabled}
				onClick={onIncrement}
				className={cn(button, "rounded-l-(--corner-radius-micro) rounded-r-(--corner-child-radius)")}
			>
				{children[1]}
			</button>
		</span>
	);
}

export {
	InputGroup,
	InputGroupAddon,
	InputGroupButton,
	InputGroupInput,
	InputGroupStepper,
	InputGroupTrigger,
};
