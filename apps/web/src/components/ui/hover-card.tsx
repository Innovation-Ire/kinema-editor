import { PreviewCard as PreviewCardPrimitive } from "@base-ui/react/preview-card";
import type * as React from "react";
import { createContext, useContext, useId, useState } from "react";

import { cn } from "#/lib/utils.ts";

/* Every hover card's timing. A card opens once the pointer has stopped on its
   trigger, not as it sweeps across a transcript of chips: Base UI's preview
   card has no rest detection, so a plain delay long enough to outlast a pass
   over a chip. The close delay lets the pointer cross the gap into the card
   (Base UI's safe polygon covers the path) without it closing. */
export const HOVER_CARD_OPEN_DELAY = 350;
export const HOVER_CARD_CLOSE_DELAY = 100;
/* Once a card is open, or for this long after one closed, the next trigger
   opens its card at once, as tooltips do in their delay group (Base UI's
   tooltip default). Preview cards have no group of their own. */
const HOVER_CARD_WARM_MS = 400;

let lastHoverCardClosedAt = Number.NEGATIVE_INFINITY;

function noteHoverCardClosed() {
	lastHoverCardClosedAt = performance.now();
}

/* Read from the page, not from a count of open roots, so a card whose root
   unmounted while open can never leave the group warm. */
function hoverCardGroupWarm() {
	return (
		performance.now() - lastHoverCardClosedAt < HOVER_CARD_WARM_MS ||
		document.querySelector('[data-slot="hover-card-content"][data-open]') !== null
	);
}

/* Base UI moved the open/close delays from the card root onto the trigger.
   This context keeps the wrapper's public API (delays on <HoverCard>) intact
   by relaying them down to the trigger, with the root's handle for opening
   it at once. A trigger tied to a card by a handle sits outside any
   <HoverCard>, so the delay defaults live here too. */
const HoverCardRootContext = createContext<{
	delay: number;
	closeDelay: number;
	open: ((triggerId: string) => void) | null;
}>({
	delay: HOVER_CARD_OPEN_DELAY,
	closeDelay: HOVER_CARD_CLOSE_DELAY,
	open: null,
});

function HoverCard<Payload>({
	openDelay = HOVER_CARD_OPEN_DELAY,
	closeDelay = HOVER_CARD_CLOSE_DELAY,
	handle,
	onOpenChange,
	...props
}: PreviewCardPrimitive.Root.Props<Payload> & {
	openDelay?: number;
	closeDelay?: number;
}) {
	/* Every root has a handle, so a warm trigger can open its card itself. */
	const [ownHandle] = useState(() => PreviewCardPrimitive.createHandle<Payload>());
	const rootHandle = handle ?? ownHandle;
	return (
		<HoverCardRootContext.Provider
			value={{
				delay: openDelay,
				closeDelay,
				open: (triggerId) => rootHandle.open(triggerId),
			}}
		>
			<PreviewCardPrimitive.Root
				data-slot="hover-card"
				handle={rootHandle}
				onOpenChange={(open, eventDetails) => {
					if (!open) noteHoverCardClosed();
					onOpenChange?.(open, eventDetails);
				}}
				{...props}
			/>
		</HoverCardRootContext.Provider>
	);
}

function HoverCardTrigger({
	delay,
	closeDelay,
	id,
	onPointerEnter,
	...props
}: React.ComponentProps<typeof PreviewCardPrimitive.Trigger>) {
	const context = useContext(HoverCardRootContext);
	const generatedId = useId();
	const triggerId = id ?? generatedId;
	return (
		<PreviewCardPrimitive.Trigger
			data-slot="hover-card-trigger"
			id={triggerId}
			delay={delay ?? context.delay}
			closeDelay={closeDelay ?? context.closeDelay}
			onPointerEnter={(event) => {
				onPointerEnter?.(event);
				/* Hover opens are mouse-only, as in Base UI. When warm, open now:
				   Base UI's own mouseenter, which follows, then finds the card open
				   and lets its delayed open lapse. */
				if (event.pointerType === "touch" || !hoverCardGroupWarm()) return;
				if (props.handle) props.handle.open(triggerId);
				else context.open?.(triggerId);
			}}
			{...props}
		/>
	);
}

/* Base UI defaults collision padding to 5px, which lets a tall card sit flush
   against the viewport edge. Sixteen keeps every hover card visibly inset from
   the page on all four sides and shrinks --available-height by the same amount,
   so a card that caps itself at that height also gets the gap. */
const HOVER_CARD_COLLISION_PADDING = 16;

function HoverCardContent({
	className,
	align = "start",
	sideOffset = 6,
	side,
	alignOffset,
	collisionPadding = HOVER_CARD_COLLISION_PADDING,
	anchor,
	...props
}: React.ComponentProps<typeof PreviewCardPrimitive.Popup> &
	Pick<
		React.ComponentProps<typeof PreviewCardPrimitive.Positioner>,
		"side" | "sideOffset" | "align" | "alignOffset" | "collisionPadding" | "anchor"
	>) {
	return (
		<PreviewCardPrimitive.Portal>
			<PreviewCardPrimitive.Positioner
				className="isolate z-50"
				align={align}
				sideOffset={sideOffset}
				side={side}
				alignOffset={alignOffset}
				collisionPadding={collisionPadding}
				anchor={anchor}
			>
				<PreviewCardPrimitive.Popup
					data-reduced-fade=""
					data-slot="hover-card-content"
					className={cn(
						/* Sheet floating panel, card radius. The popover recipe: 200ms
						   in from 0.97 on the ease-out, 150ms out, no overshoot. */
						"surface-float z-50 w-80 origin-(--transform-origin) rounded-lg p-3 text-popover-foreground outline-hidden",
						"transition-[opacity,scale] duration-(--duration-base) ease-out data-starting-style:opacity-0 data-ending-style:opacity-0 data-ending-style:duration-(--duration-fast) motion-safe:data-starting-style:scale-(--scale-popover) motion-safe:data-ending-style:scale-(--scale-popover)",
						className,
					)}
					{...props}
				/>
			</PreviewCardPrimitive.Positioner>
		</PreviewCardPrimitive.Portal>
	);
}

export { HoverCard, HoverCardTrigger, HoverCardContent };
