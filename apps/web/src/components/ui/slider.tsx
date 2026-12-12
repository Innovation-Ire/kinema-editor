import { Slider as SliderPrimitive } from "@base-ui/react/slider";
import type * as React from "react";

import { cn } from "#/lib/utils.ts";

/* Slider: a slim track, a primary-key range, and the switch's white
   thumb. The unfilled track is the switch's off track (--switch-track, a
   solid grey with no ring), so the slider still reads as a track at its
   minimum (the field recess it used measured
   1.1:1 and left a lone thumb); the range wears the brand like a switch
   that's on; the thumb is the switch's thumb (white,
   --shadow-switch-thumb), so the two controls read as one family.

   The thumb has a 44px invisible hit area (::after) so it's easy to grab
   on touch, and the keyboard focus ring sits around it. `aria-label`
   names the thumb's range input (the control a screen reader lands on),
   not the wrapper. Pass an array value for a range: one thumb per value.

   shape="square" is the stepped setting slider (the model picker's
   reasoning level): a 16px-tall light track with 6px corners holding a
   flush 16px square thumb with the same corners, both outlined by one
   hairline ring drawn outside their boxes, so where the thumb meets an end
   the two outlines are one line. The fill runs the track's full height to
   the thumb's centre and wears `tone`: muted grey, or the brand, which
   can hold `indicatorContent` (PixelSparkle) clipped to it. With `marks`,
   a light 8px line marks each step (up to MAX_MARKS), under the fill, so
   only the stops ahead show. Thumb and fill glide to each value, and the
   fill eases between tones. */

/* The square slider's thumb and fill glide between values over 200ms; with
   reduced motion they jump. */
const GLIDE = "duration-200 ease-settle motion-reduce:transition-none";
const HAIRLINE_RING = "shadow-(--shadow-square-hairline)";
/* Marks show only for sliders with this many stops or fewer. */
const MAX_MARKS = 20;
const FOCUS_RING =
	"has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-focus-ring";

function Slider({
	className,
	value,
	defaultValue,
	indicatorContent,
	marks = false,
	shape = "round",
	tone = "muted",
	"aria-label": ariaLabel,
	...props
}: React.ComponentProps<typeof SliderPrimitive.Root> & {
	/* Square only: drawn inside the fill and clipped to it. */
	indicatorContent?: React.ReactNode;
	/* Square only: a light mark at each value step. */
	marks?: boolean;
	shape?: "round" | "square";
	/* Square only: the fill's colour. */
	tone?: "muted" | "brand";
}) {
	const current = value ?? defaultValue;
	const thumbs = Array.isArray(current) ? current.length : 1;
	if (shape === "square") {
		const { max = 100, min = 0, step = 1 } = props;
		const stops = Math.round((max - min) / step) + 1;
		const markCount = marks && stops <= MAX_MARKS ? stops : 0;
		return (
			<SliderPrimitive.Root
				data-slot="slider"
				data-shape="square"
				thumbAlignment="edge"
				value={value}
				defaultValue={defaultValue}
				className={cn("w-full data-disabled:cursor-not-allowed data-disabled:opacity-50", className)}
				{...props}
			>
				<SliderPrimitive.Control className="flex h-5 w-full cursor-pointer touch-none items-center select-none data-disabled:cursor-not-allowed">
					<SliderPrimitive.Track className={cn("relative h-4 w-full rounded-sm bg-control", HAIRLINE_RING)}>
						{markCount > 1 ? (
							<div aria-hidden="true" className="pointer-events-none absolute inset-0">
								{Array.from({ length: markCount }, (_, stop) => stop).map((stop) => (
									<span
										key={stop}
										/* Centred where the 16px thumb stops at this step. */
										style={{
											left: `calc(8px + (100% - 16px) * ${stop / (markCount - 1)})`,
										}}
										className="absolute top-1/2 h-2 w-px -translate-x-1/2 -translate-y-1/2 rounded-full bg-border"
									/>
								))}
							</div>
						) : null}
						<SliderPrimitive.Indicator
							className={cn(
								"overflow-hidden rounded-sm transition-[width,background-color]",
								GLIDE,
								tone === "brand" ? "bg-brand" : "bg-border",
							)}
						>
							{indicatorContent}
						</SliderPrimitive.Indicator>
						{Array.from({ length: thumbs }, (_, index) => (
							<SliderPrimitive.Thumb
								// biome-ignore lint/suspicious/noArrayIndexKey: a square slider thumb's identity is its index in the value array
								key={index}
								index={index}
								data-slot="slider-thumb"
								aria-label={ariaLabel}
								className={cn(
									"size-4 rounded-sm bg-(--switch-thumb) transition-[left]",
									GLIDE,
									HAIRLINE_RING,
									FOCUS_RING,
								)}
							/>
						))}
					</SliderPrimitive.Track>
				</SliderPrimitive.Control>
			</SliderPrimitive.Root>
		);
	}
	return (
		<SliderPrimitive.Root
			data-slot="slider"
			/* The thumb stays inside the track at min and max instead of
			   hanging half its width past the ends. */
			thumbAlignment="edge"
			value={value}
			defaultValue={defaultValue}
			className={cn(
				"group/slider w-full data-disabled:cursor-not-allowed data-disabled:opacity-50",
				className,
			)}
			{...props}
		>
			<SliderPrimitive.Control className="flex h-5 w-full touch-none items-center select-none">
				<SliderPrimitive.Track className="relative h-1.5 w-full rounded-full bg-(--switch-track)">
					<SliderPrimitive.Indicator className="rounded-full bg-primary-key" />
					{Array.from({ length: thumbs }, (_, index) => (
						<SliderPrimitive.Thumb
							// biome-ignore lint/suspicious/noArrayIndexKey: a thumb's identity is its index in the value array
							key={index}
							index={index}
							data-slot="slider-thumb"
							aria-label={ariaLabel}
							/* Base UI positions the thumb absolutely; the ::after hit
							   area (16 + 2 × 14 = 44px) is part of it, so pressing near
							   the thumb grabs it rather than jumping the value. Focus
							   lands on the visually hidden <input> inside, so the ring
							   keys off :has(:focus-visible). */
							className={cn(
								"size-4 rounded-full bg-(--switch-thumb) shadow-(--shadow-switch-thumb) transition-[box-shadow] duration-(--duration-fast) ease-out hover:shadow-(--elevation-2) data-dragging:shadow-(--elevation-2) data-dragging:duration-(--duration-instant) after:absolute after:-inset-3.5 after:rounded-full after:content-['']",
								FOCUS_RING,
							)}
						/>
					))}
				</SliderPrimitive.Track>
			</SliderPrimitive.Control>
		</SliderPrimitive.Root>
	);
}

export { Slider };
