/* eslint-disable react-doctor/only-export-components -- the CVA variant factory is part of this UI primitive's public styling contract */
"use client";

import { Tabs as TabsPrimitive } from "@base-ui/react/tabs";
import type * as React from "react";
import { useRef } from "react";

import { XIcon } from "#/components/icons/icons.tsx";
import { segmentedTrackVariants } from "#/components/ui/segmented-track.ts";
import { SEGMENT_LABEL_CLASS, SEGMENTED_THUMB, useSlidingThumb } from "#/components/ui/toggle-group.tsx";
import { cn } from "#/lib/utils.ts";

/* Stock shadcn tabs (Base UI port) on ui/toggle-group's segmented material,
   plus one addition: the active pill is a single indicator that slides
   between triggers, instead of each trigger painting its own static active
   background. It is the toggle-group thumb, driven by the same
   useSlidingThumb (keyed on the active tab's data-active): it slides on
   translate and takes each tab's width, so its corners stay round. */

function Tabs({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.Root>) {
	return <TabsPrimitive.Root data-slot="tabs" className={cn("flex flex-col gap-2", className)} {...props} />;
}

function TabsList({
	className,
	children,
	/* Base UI Tabs default to manual activation; Radix defaulted to automatic
	   (arrow keys switch tabs immediately). Restore that so keyboard users don't
	   need an extra Enter/Space. Consumers can still pass activateOnFocus={false}. */
	activateOnFocus = true,
	/* The default segmented control (recessed track + one sliding indicator).
	   Set false for a bare row of individual chips whose active state is painted
	   by the trigger itself (e.g. the thread docked-panel tabs, Figma 3211:2891). */
	indicator = true,
	...props
}: React.ComponentProps<typeof TabsPrimitive.List> & { indicator?: boolean }) {
	const thumbRef = useRef<HTMLSpanElement>(null);
	useSlidingThumb(thumbRef, indicator, '[data-slot="tabs-trigger"]', "data-active");
	return (
		<TabsPrimitive.List
			data-slot="tabs-list"
			activateOnFocus={activateOnFocus}
			className={cn(
				indicator
					? /* The segmented control: ui/toggle-group's lg track (36px,
						 4px padding, 12px track / 8px segments) with a sliding
						 indicator that carries its raised thumb. */
						cn(segmentedTrackVariants({ size: "lg" }), "justify-center text-secondary-foreground")
					: "relative inline-flex w-fit items-center gap-1",
				className,
			)}
			{...props}
		>
			{indicator ? (
				<span
					ref={thumbRef}
					aria-hidden
					data-slot="tabs-indicator"
					className={cn(SEGMENTED_THUMB, "absolute top-0 left-0 opacity-0")}
				/>
			) : null}
			{children}
		</TabsPrimitive.List>
	);
}

function TabsTrigger({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.Tab>) {
	return (
		<TabsPrimitive.Tab
			data-slot="tabs-trigger"
			className={cn(
				/* The sliding TabsList indicator carries the raised key; the trigger
				   holds the toggle-group segment label (muted ink, foreground on
				   hover and when active, inset focus ring). The
				   reserved 0.714px transparent border is the edge the docked
				   bare-variant paints on its active tab via DOCK_TAB_CLASS. */
				SEGMENT_LABEL_CLASS,
				"h-7 flex-1 border border-transparent px-3 py-0 text-regular transition-[background-color,border-color,box-shadow] duration-(--duration-fast) ease-out disabled:pointer-events-none disabled:opacity-50 data-active:text-foreground",
				className,
			)}
			{...props}
		/>
	);
}

/* A closable tab's close key. It sits in the tab's wrapper (the element
   that carries `group/tab` and holds the TabsTrigger), not inside the
   trigger, so it stays a separate button. With hover it is a 14px glyph
   over the tab's leading 14px icon (pl-2.5), hidden until the tab is
   hovered; its 24px highlight is a ::before, so a short tab's label still
   selects it. Without hover (touch) it leaves the icon alone and sits in
   flow at the active tab's trailing edge as a 24px key. On a coarse
   pointer its ::after grows the hit area to a full 44 x 44 centred on the
   key, 10px on every side. The key's trailing margin grows from 4px to
   10px there, so the area ends at the tab wrapper's own edge: it never
   reaches past the wrapper, so the next tab and the strip's "Open in a
   new tab" key (whose own 44px area starts at that edge) keep their whole
   hit areas, and the tablist's scroller never clips it.
   The trigger hides its icon while the key shows with
   `group-hover/tab:*:first:opacity-0`.
   The key is pointer-only: it is hidden from assistive tech and out of the
   tab order, because a tablist may own nothing but tabs (axe
   aria-required-children). Keyboard and screen-reader users close a tab
   with Delete on the tab and with a close key the consumer renders outside
   the tablist (ThreadTabStrip's `data-tab-close-proxy`). */
function TabsClose({ className, children, ...props }: React.ComponentProps<"button">) {
	return (
		<button
			type="button"
			data-slot="tabs-close"
			data-tab-close
			aria-hidden="true"
			tabIndex={-1}
			className={cn(
				"pointer-events-none absolute top-1/2 left-2.5 z-[2] flex size-3.5 -translate-y-1/2 items-center justify-center text-muted-foreground opacity-0 outline-none group-hover/tab:pointer-events-auto group-hover/tab:opacity-100 before:absolute before:-inset-1.25 before:rounded-md hover:text-foreground hover:before:bg-state-press focus-visible:pointer-events-auto focus-visible:text-foreground focus-visible:opacity-100 focus-visible:before:outline-2 focus-visible:before:-outline-offset-2 focus-visible:before:outline-focus-ring [@media(hover:none)]:relative [@media(hover:none)]:inset-auto [@media(hover:none)]:mr-1 [@media(hover:none)]:hidden [@media(hover:none)]:size-6 [@media(hover:none)]:translate-y-0 [@media(hover:none)]:before:inset-0.5 [@media(hover:none)]:group-data-active/tab:pointer-events-auto [@media(hover:none)]:group-data-active/tab:flex [@media(hover:none)]:group-data-active/tab:opacity-100 [@media(hover:none)_and_(pointer:coarse)]:mr-2.5 [@media(hover:none)_and_(pointer:coarse)]:after:absolute [@media(hover:none)_and_(pointer:coarse)]:after:-inset-2.5 [@media(hover:none)_and_(pointer:coarse)]:after:content-['']",
				className,
			)}
			{...props}
		>
			{children ?? <XIcon className="relative size-3.5" />}
		</button>
	);
}

function TabsContent({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.Panel>) {
	return (
		<TabsPrimitive.Panel
			data-slot="tabs-content"
			/* Switches are instant: a tab change is high-frequency. */
			className={cn("flex-1 outline-none", className)}
			{...props}
		/>
	);
}

export { Tabs, TabsList, TabsTrigger, TabsClose, TabsContent };
