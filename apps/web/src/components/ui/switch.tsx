import { Switch as SwitchPrimitive } from "@base-ui/react/switch";
import type * as React from "react";

import { cn } from "#/lib/utils.ts";

/* A conventional pill switch: a rounded track and a round thumb, so the
   position reads at a glance. Off is the solid --switch-track fill with no
   outline ring, like the checkbox face; on is the brand
   (--brand) under the same white thumb, the one place a control wears the
   brand colour. The track and
   thumb colours, their transitions and the hover state live in the
   .switch-track / .switch-thumb recipes (styles/components.css): hover
   steps the track one tint, and doesn't show on a disabled or read-only
   switch. The thumb is a pill with a soft chip shadow. Hovering stretches
   it toward the side it will move to (Linear's switch). Position, width
   and the anchoring margin all run on one clock (200ms, in-out), so a
   click while hovered moves both edges the same way at once and lands
   without a wobble; the stretch only eases back when the pointer leaves.
   (The stretch used to run on a faster clock than the slide, so its edges
   moved at different speeds mid-toggle and read as an elastic bounce.)
   Invalid (aria-invalid, or Base UI's data-invalid inside a Field) recolours
   the off track's own edge destructive: one edge, never a second band, and
   an outlined pale track reads unlike the solid brand-red on state; the
   focus outline sits outside it. The ::after pad grows the hit target
   without moving the track: past 24px for a mouse, and to 44 x 44 on a
   coarse pointer (default 36 x 20 + 4 / 12, sm 28 x 16 + 8 / 14).

   shape="square" pairs with the square Slider (the model picker's card): a
   32 x 16 light track with 6px corners holding a flush 16px square thumb
   with the same corners, both outlined by one hairline ring drawn outside
   their boxes, so at either end the two outlines are one line. Hover steps
   the track one tint; on is the brand. `size` doesn't apply. */
const SQUARE_HAIRLINE_RING = "shadow-(--shadow-square-hairline)";

function Switch({
	className,
	shape = "round",
	size = "default",
	...props
}: React.ComponentProps<typeof SwitchPrimitive.Root> & {
	shape?: "round" | "square";
	size?: "sm" | "default";
}) {
	if (shape === "square")
		return (
			<SwitchPrimitive.Root
				data-slot="switch"
				data-shape="square"
				className={cn(
					"relative inline-flex h-4 w-8 shrink-0 cursor-pointer items-center rounded-sm bg-control transition-[background-color] duration-150 hover:bg-switch-track data-checked:bg-brand data-checked:hover:bg-brand/90 dark:data-checked:bg-brand after:absolute after:-inset-1 after:content-[''] pointer-coarse:after:-inset-3.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring data-disabled:cursor-not-allowed data-disabled:opacity-50 data-readonly:cursor-default",
					SQUARE_HAIRLINE_RING,
					className,
				)}
				{...props}
			>
				<SwitchPrimitive.Thumb
					data-slot="switch-thumb"
					className={cn(
						"pointer-events-none block size-4 rounded-sm bg-(--switch-thumb) transition-transform duration-150 ease-settle data-checked:translate-x-4 rtl:data-checked:-translate-x-4 motion-reduce:transition-none forced-colors:bg-[CanvasText]",
						SQUARE_HAIRLINE_RING,
					)}
				/>
			</SwitchPrimitive.Root>
		);
	return (
		<SwitchPrimitive.Root
			data-slot="switch"
			data-size={size}
			className={cn(
				"switch-track peer group/switch relative inline-flex shrink-0 items-center rounded-full p-0.5 inset-ring inset-ring-transparent data-checked:not-aria-invalid:not-data-invalid:inset-ring-transparent after:absolute after:-inset-1 after:content-[''] pointer-coarse:after:-inset-y-3 pointer-coarse:data-[size=sm]:after:-inset-x-2 pointer-coarse:data-[size=sm]:after:-inset-y-3.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring aria-invalid:inset-ring-destructive data-invalid:inset-ring-destructive data-disabled:cursor-not-allowed data-disabled:opacity-50 data-readonly:cursor-default data-[size=default]:h-5 data-[size=default]:w-9 data-[size=sm]:h-4 data-[size=sm]:w-7 forced-colors:border forced-colors:border-[CanvasText]",
				/* The thumb's size (also its travel) and how far it stretches
				   toward the other side under the pointer (--switch-stretch, set
				   from --switch-reach on hover): 3px, 2px at sm, none when
				   disabled or read-only. */
				"[--switch-thumb-size:--spacing(4)] [--switch-reach:--spacing(0.75)] [--switch-stretch:--spacing(0)] hover:[--switch-stretch:var(--switch-reach)] data-[size=sm]:[--switch-thumb-size:--spacing(3)] data-[size=sm]:[--switch-reach:--spacing(0.5)] data-disabled:[--switch-reach:--spacing(0)] data-readonly:[--switch-reach:--spacing(0)]",
				className,
			)}
			{...props}
		>
			<SwitchPrimitive.Thumb
				data-slot="switch-thumb"
				className={cn(
					/* Width and margin are layout, so they snap to the pixel grid
					   together and the far edge holds still; off grows toward the
					   end, on keeps its translate and grows back toward the start
					   on a negative inline-start margin. A pill on width, never a
					   scale, so the ends stay round; the margin mirrors for RTL. */
					"switch-thumb pointer-events-none block h-(--switch-thumb-size) w-[calc(var(--switch-thumb-size)+var(--switch-stretch))] rounded-full data-checked:ms-[calc(var(--switch-stretch)*-1)] shadow-(--shadow-switch-thumb) data-checked:translate-x-(--switch-thumb-size) rtl:data-checked:-translate-x-(--switch-thumb-size) forced-colors:bg-[CanvasText]",
				)}
			/>
		</SwitchPrimitive.Root>
	);
}

export { Switch };
