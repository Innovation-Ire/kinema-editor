import { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import type * as React from "react";

import { XIcon } from "#/components/icons/icons.tsx";
import { PhoneSheetHeader } from "#/components/kit/sheet-dialog.tsx";
import {
	MOBILE_SHEET_BACKDROP_MOTION_CLASS,
	MOBILE_SHEET_EDGE_CLASS,
	MOBILE_SHEET_SLIDE_CLASS,
	PHONE_SHEET_CLOSE_CLASS,
} from "#/components/kit/sheet-dialog-classes.ts";
import { MENU_MOTION, MENU_SURFACE } from "#/components/ui/menu.ts";
import { cn } from "#/lib/utils.ts";

function Popover({ ...props }: React.ComponentProps<typeof PopoverPrimitive.Root>) {
	return <PopoverPrimitive.Root data-slot="popover" {...props} />;
}

function PopoverTrigger({ ...props }: React.ComponentProps<typeof PopoverPrimitive.Trigger>) {
	return <PopoverPrimitive.Trigger data-slot="popover-trigger" {...props} />;
}

function PopoverContent({
	className,
	align = "center",
	sideOffset = 4,
	side,
	alignOffset,
	anchor,
	collisionAvoidance,
	portalRoot,
	sheetOnMobile = false,
	sheetTitle,
	motion = "popover",
	children,
	...props
}: React.ComponentProps<typeof PopoverPrimitive.Popup> &
	Pick<
		React.ComponentProps<typeof PopoverPrimitive.Positioner>,
		"side" | "sideOffset" | "align" | "alignOffset" | "anchor" | "collisionAvoidance"
	> & {
		/* A popup opened inside a modal sheet must stay in that sheet's DOM
		   subtree. Otherwise the sheet treats presses in the body-level portal
		   as outside interactions and dismisses before the selected action runs. */
		portalRoot?: HTMLElement | null;
		/* Below md, dock the popup to the bottom edge as a sheet over a scrim,
		   as ui/select.tsx does. The `!` overrides beat Floating UI's inline
		   coordinates only on phones. */
		sheetOnMobile?: boolean;
		/* The phone sheet's title row (with a close), under the grabber every
		   sheetOnMobile popup gets. The header is full-bleed inside the popup,
		   so pair it with content that owns its own padding (p-0 popups). */
		sheetTitle?: React.ReactNode;
		/* "popover" (default): content grows out of its trigger, 200ms in
		   from 0.97, 150ms out. "menu": a list of choices (model, project,
		   repo and branch pickers) on the one menu (ui/menu.ts), moving as
		   the Selects and dropdowns do. */
		motion?: "popover" | "menu";
	}) {
	const content = (
		<PopoverPrimitive.Positioner
			className={cn(
				"isolate z-50",
				sheetOnMobile &&
					"max-md:!fixed max-md:!inset-x-0 max-md:!top-auto max-md:!bottom-0 max-md:!transform-none",
			)}
			align={align}
			sideOffset={sideOffset}
			side={side}
			alignOffset={alignOffset}
			anchor={anchor}
			collisionAvoidance={collisionAvoidance}
		>
			<PopoverPrimitive.Popup
				data-reduced-fade=""
				data-slot="popover-content"
				className={cn(
					/* Sheet floating panel (see /demos/components → dropdowns). */
					"z-50 w-72 origin-(--transform-origin) overscroll-contain p-4 text-popover-foreground outline-hidden",
					motion === "menu"
						? cn(
								MENU_SURFACE,
								MENU_MOTION,
								sheetOnMobile ? "md:motion-reduce:transition-none" : "motion-reduce:transition-none",
							)
						: "surface-float rounded-lg transition-[opacity,scale] duration-(--duration-base) ease-out data-instant:transition-none data-starting-style:opacity-0 data-ending-style:opacity-0 data-ending-style:duration-(--duration-fast) motion-safe:data-starting-style:scale-(--scale-popover) motion-safe:data-ending-style:scale-(--scale-popover)",
					className,
					sheetOnMobile &&
						cn(
							"max-md:!max-h-[85dvh] max-md:!w-full max-md:!max-w-none",
							MOBILE_SHEET_EDGE_CLASS,
							MOBILE_SHEET_SLIDE_CLASS,
						),
				)}
				{...props}
			>
				{sheetOnMobile ? (
					<PhoneSheetHeader
						title={sheetTitle}
						close={
							sheetTitle ? (
								<PopoverPrimitive.Close aria-label="Close" className={PHONE_SHEET_CLOSE_CLASS}>
									<XIcon />
								</PopoverPrimitive.Close>
							) : null
						}
					/>
				) : null}
				{children}
			</PopoverPrimitive.Popup>
		</PopoverPrimitive.Positioner>
	);

	return (
		<PopoverPrimitive.Portal container={portalRoot ?? undefined}>
			{sheetOnMobile ? (
				<PopoverPrimitive.Backdrop
					data-reduced-fade=""
					className={cn(
						"fixed inset-0 z-50 bg-black/40 md:hidden dark:bg-black/65",
						MOBILE_SHEET_BACKDROP_MOTION_CLASS,
					)}
				/>
			) : null}
			{content}
		</PopoverPrimitive.Portal>
	);
}

function PopoverHeader({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			data-slot="popover-header"
			className={cn("flex flex-col gap-1 text-regular", className)}
			{...props}
		/>
	);
}

function PopoverTitle({ className, ...props }: React.ComponentProps<"h2">) {
	return <div data-slot="popover-title" className={cn("font-medium", className)} {...props} />;
}

function PopoverDescription({ className, ...props }: React.ComponentProps<"p">) {
	return <p data-slot="popover-description" className={cn("text-muted-foreground", className)} {...props} />;
}

export { Popover, PopoverTrigger, PopoverContent, PopoverHeader, PopoverTitle, PopoverDescription };
