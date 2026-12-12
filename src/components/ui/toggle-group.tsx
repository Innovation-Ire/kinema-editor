import { Toggle as TogglePrimitive } from "@base-ui/react/toggle";
import { ToggleGroup as ToggleGroupPrimitive } from "@base-ui/react/toggle-group";
import { cva } from "class-variance-authority";
import { createContext, type RefObject, use, useLayoutEffect, useRef } from "react";

import { cn } from "#/lib/utils.ts";
import { type SegmentedSize, type SegmentedStretch, segmentedTrackVariants } from "./segmented-track.ts";

/* The one segmented control. A recessed --inset track holds the segments;
   a single-select group marks its choice with one raised --segment-thumb
   that slides between segments, a `multiple` group raises each pressed
   segment in place. kit/SegmentedControl is this component with a
   single-value API, and ui/tabs draws its list from the same material.

   Ladder (track / segment). Track radius and padding publish the
   concentric segment radius, r = (h − 12) / 2 on the control ladder:
   - sm: 24 / 20, 6 track / 4 segments, mini labels;
   - md: 32 / 28, 10 / 8;
   - lg: 36 / 28, 12 / 8, the default and the ui/tabs list;
   - stretch="mobile": below md, 44 / 36 at 16 / 12, filling the row.
   stretch="full" fills the row at every width, one equal share each. */

/* The raised key: the sliding thumb here and the ui/tabs indicator. It
   slides on `translate` and takes the new segment's width on `width`, 200ms
   on the settle curve (useSlidingThumb). Width, not a horizontal `scale`: a
   scale stretches the rounded corners into ellipses that snap back when
   the slide lands. The thumb is absolutely positioned and alone in its
   layer, so its width change lays out nothing else; the labels are
   siblings, so the text never moves. */
const SEGMENTED_THUMB =
	"pointer-events-none rounded-concentric bg-segment-thumb shadow-(--shadow-segment-thumb) transition-[translate,width] duration-(--duration-base) ease-settle";

/* A segment's label: muted ink that firms up on hover and when chosen.
   Ink is not transitioned, so it lands with the thumb rather than trailing
   it. Focus is an inset ring, so a clipping track never cuts it. A segment
   is a selection, not a key that fires, so it never sinks on press. */
const SEGMENT_LABEL_CLASS =
	"relative z-[1] inline-flex items-center justify-center gap-1.5 rounded-concentric font-medium whitespace-nowrap text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus-ring [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5";

const segmentedItemVariants = cva(
	cn(
		SEGMENT_LABEL_CLASS,
		"shrink-0 py-0 transition-[background-color,box-shadow] duration-(--duration-fast) ease-out data-[pressed]:text-foreground data-disabled:pointer-events-none",
	),
	{
		variants: {
			/* sm and a free-standing lg pad their hit area to the track's full
			   height (24 or 36) with a ::after; md and stretched segments take
			   the 44px data-touch-target instead (see touchTarget below). */
			size: {
				sm: "h-5 px-2.5 text-mini after:absolute after:inset-x-0 after:-inset-y-0.5 after:content-['']",
				md: "h-7 px-3 text-regular",
				lg: "h-7 px-3 text-regular",
			},
			stretch: {
				none: "",
				full: "flex-1",
				mobile: "max-md:h-9 max-md:w-auto max-md:flex-1",
			},
			/* A `multiple` group has no single thumb: each pressed segment
			   raises its own key. */
			fill: {
				true: "data-[pressed]:bg-segment-thumb data-[pressed]:shadow-(--shadow-segment-thumb)",
				false: "",
			},
			/* Per-segment dimming applies only while the control is live, so
			   it never multiplies the track's 50%. */
			groupDisabled: {
				true: "",
				false: "data-disabled:opacity-30",
			},
		},
		compoundVariants: [
			{
				size: "lg",
				stretch: "none",
				class: "after:absolute after:inset-x-0 after:-inset-y-1 after:content-['']",
			},
		],
		defaultVariants: {
			size: "lg",
			stretch: "none",
			fill: false,
			groupDisabled: false,
		},
	},
);

const SegmentedContext = createContext<{
	size: SegmentedSize;
	stretch: SegmentedStretch | "none";
	fill: boolean;
	underline: boolean;
	disabled: boolean;
}>({ size: "lg", stretch: "none", fill: true, underline: false, disabled: false });

const SEGMENT = ':is([data-slot="toggle-group-item"],[data-slot="segmented-control-item"])';

/* An item's box in its track's padding box, at sub-pixel precision and
   through any wrapper (a closable tab sits in one). The size is the
   untransformed computed size; the position comes from the item's centre,
   divided by any scale on the track's ancestors (a dialog zooming in). */
function boxInTrack(track: HTMLElement, item: HTMLElement) {
	const style = getComputedStyle(item);
	const width = Number.parseFloat(style.width) || item.offsetWidth;
	const height = Number.parseFloat(style.height) || item.offsetHeight;
	const trackRect = track.getBoundingClientRect();
	const itemRect = item.getBoundingClientRect();
	const trackStyle = getComputedStyle(track);
	const scaleX = trackRect.width / (Number.parseFloat(trackStyle.width) || 1);
	const scaleY = trackRect.height / (Number.parseFloat(trackStyle.height) || 1);
	const x =
		(itemRect.left + itemRect.width / 2 - trackRect.left) / scaleX +
		track.scrollLeft -
		track.clientLeft -
		width / 2;
	const y =
		(itemRect.top + itemRect.height / 2 - trackRect.top) / scaleY +
		track.scrollTop -
		track.clientTop -
		height / 2;
	return [x, y, width, height] as const;
}

/* Size-watch the track and its items: a label that widens moves its
   neighbours inside a track that keeps its size. Re-observing one is a
   no-op, so this runs again whenever the items change. */
function watchTrackSizes(resize: ResizeObserver, track: HTMLElement, item: string) {
	resize.observe(track);
	for (const element of track.querySelectorAll(item)) resize.observe(element);
}

/* Mirror the chosen item's box into the thumb, which sits in the track
   (its parent). A choice (`attribute` moving) slides it: `translate` to the
   new left edge and `width` to the new segment's width, together, so the
   corners stay exactly round all the way. A layout change (the track or
   any item resizing on a font load or label change, an item added)
   re-places it in the same frame with the transition off, as does the
   first placement, so it appears in place rather than sliding in from the
   corner; so does every move under reduced motion. Written straight to the
   DOM, so a choice never waits on a render. The box is set !important so a
   caller's `[&>*]:` item classes can't resize the thumb. */
function useSlidingThumb(
	thumbRef: RefObject<HTMLSpanElement | null>,
	enabled: boolean,
	item = SEGMENT,
	attribute = "data-pressed",
) {
	useLayoutEffect(() => {
		const thumb = thumbRef.current;
		const track = thumb?.parentElement;
		if (!enabled || !thumb || !track) return;
		const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
		let placed: string | null = null;
		const set = (property: string, value: string) => thumb.style.setProperty(property, value, "important");
		const place = (slide: boolean) => {
			const chosen = track.querySelector<HTMLElement>(`${item}[${attribute}]`);
			const box = chosen ? boxInTrack(track, chosen) : null;
			const key = box?.map((value) => value.toFixed(2)).join() ?? null;
			if (key === placed) return;
			const snap = !slide || placed === null || reduce.matches;
			placed = key;
			if (!box) {
				thumb.style.removeProperty("opacity");
				return;
			}
			const [x, y, width, height] = box;
			if (snap) thumb.style.transition = "none";
			set("translate", `${x}px ${y}px`);
			set("width", `${width}px`);
			set("height", `${height}px`);
			thumb.style.opacity = "1";
			if (snap) {
				/* Commit the snapped box before the transition comes back. */
				thumb.getBoundingClientRect();
				thumb.style.transition = "";
			}
		};
		const resize = new ResizeObserver(() => place(false));
		place(false);
		watchTrackSizes(resize, track, item);
		const mutation = new MutationObserver((records) => {
			watchTrackSizes(resize, track, item);
			place(records.some((record) => record.attributeName === attribute));
		});
		mutation.observe(track, {
			subtree: true,
			childList: true,
			characterData: true,
			attributes: true,
			attributeFilter: [attribute],
		});
		return () => {
			resize.disconnect();
			mutation.disconnect();
		};
	}, [enabled, thumbRef, item, attribute]);
}

/* Single-select by default (Base UI unpresses the others; pressing the
   pressed segment clears the group, so callers that always keep a choice
   ignore the empty array); pass `multiple` for independent toggles.
   `value`/`defaultValue` are arrays either way. Arrow keys move focus
   between segments (roving tabindex), Space or Enter presses. */
function ToggleGroup<Value extends string = string>({
	className,
	size = "lg",
	stretch,
	underline = false,
	multiple = false,
	disabled = false,
	children,
	...props
}: Omit<ToggleGroupPrimitive.Props<Value>, "className"> & {
	className?: string;
	size?: SegmentedSize;
	stretch?: SegmentedStretch;
	/** Flat navigation tabs for a toolbar or panel. */
	underline?: boolean;
}) {
	const thumbRef = useRef<HTMLSpanElement>(null);
	useSlidingThumb(thumbRef, !multiple && !underline);
	return (
		<ToggleGroupPrimitive<Value>
			data-slot="toggle-group"
			multiple={multiple}
			disabled={disabled}
			className={cn(
				segmentedTrackVariants({ size, stretch }),
				underline && "h-full gap-4 rounded-none bg-transparent p-0 shadow-none",
				className,
			)}
			{...props}
		>
			{multiple || underline ? null : (
				<span
					ref={thumbRef}
					aria-hidden
					data-slot="toggle-group-thumb"
					className={cn(SEGMENTED_THUMB, "absolute top-0 left-0 opacity-0")}
				/>
			)}
			<SegmentedContext.Provider
				value={{
					size,
					stretch: stretch ?? "none",
					fill: multiple,
					underline,
					disabled,
				}}
			>
				{children}
			</SegmentedContext.Provider>
		</ToggleGroupPrimitive>
	);
}

function ToggleGroupItem<Value extends string = string>({
	className,
	...props
}: Omit<TogglePrimitive.Props<Value>, "className"> & { className?: string }) {
	const { size, stretch, fill, disabled, underline } = use(SegmentedContext);
	/* 28 and 36px segments get a 44px-tall touch area that keeps the
	   segment's width, except a free-standing lg segment, which pads to its
	   track instead so it never spills out of a scrolling header. */
	const touchTarget = size === "md" || (size === "lg" && stretch !== "none");
	return (
		<TogglePrimitive<Value>
			data-slot="toggle-group-item"
			data-touch-target={touchTarget ? "y" : undefined}
			className={cn(
				segmentedItemVariants({
					size,
					stretch,
					fill,
					groupDisabled: disabled,
				}),
				underline &&
					"h-full min-w-10 rounded-none px-0 before:absolute before:inset-x-0 before:bottom-0 before:h-0.5 before:rounded-full data-pressed:before:bg-current",
				className,
			)}
			{...props}
		/>
	);
}

export { SEGMENT_LABEL_CLASS, SEGMENTED_THUMB, ToggleGroup, ToggleGroupItem, useSlidingThumb };
