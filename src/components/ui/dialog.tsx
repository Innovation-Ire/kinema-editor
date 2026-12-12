"use client";

import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import type * as React from "react";
import { XIcon } from "#/components/icons/icons.tsx";
import { DIALOG_CANCEL_BUTTON_CLASS } from "#/components/kit/sheet-dialog-classes.ts";
import { Button } from "#/components/ui/button.tsx";
import { NESTED_DIALOG_SCROLL_PROPS } from "#/components/ui/nested-dialog-scroll.ts";
import { cn } from "#/lib/utils.ts";

/* The dialog primitive, for compositions kit/SheetDialog doesn't cover:
   shortcuts, media, bespoke layouts. A form flow (a title, labelled fields,
   Cancel and one action) is a SheetDialog, the house dialog: its full-bleed
   footer band, field labels and hints, and its phone sheet keep every such
   flow the same. */
function Dialog({ ...props }: React.ComponentProps<typeof DialogPrimitive.Root>) {
	return <DialogPrimitive.Root data-slot="dialog" {...props} />;
}

function DialogTrigger({ ...props }: React.ComponentProps<typeof DialogPrimitive.Trigger>) {
	return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />;
}

function DialogPortal({ ...props }: React.ComponentProps<typeof DialogPrimitive.Portal>) {
	return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />;
}

function DialogClose({ ...props }: React.ComponentProps<typeof DialogPrimitive.Close>) {
	return <DialogPrimitive.Close data-slot="dialog-close" {...props} />;
}

function DialogOverlay({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Backdrop>) {
	return (
		<DialogPrimitive.Backdrop
			/* Base UI skips a nested dialog's backdrop, leaving only its
			   unstyled internal one, which stacks under the parent's z-50 popup:
			   clicks beside a dialog opened from Settings landed on the Settings
			   panel and never dismissed it. This one stacks above the parent. */
			forceRender
			{...NESTED_DIALOG_SCROLL_PROPS}
			data-reduced-fade=""
			data-slot="dialog-overlay"
			className={cn(
				/* A plain dim, no backdrop blur: fading a viewport-wide blur
				   re-blurs everything behind it every frame, which made the
				   fade choppy. Same clock as the popup: 250ms in on the
				   entrance curve, 100ms out. A transition holds
				   data-ending-style's opacity-0 until unmount, so the backdrop
				   never snaps back before the popup leaves, and it reverses
				   mid-flight when the dialog reopens.

				   The entrance starts from CSS @starting-style (starting:), which
				   the browser applies on the frame the element is inserted, not
				   from Base UI's data-starting-style, which it clears a few frames
				   later: the fade begins ~25ms sooner. While closing, the layers
				   drop pointer events, so a trackpad swipe that starts during
				   the fade latches onto the page instead of a vanishing backdrop
				   (which left the whole gesture, momentum included, dead).

				   No standing will-change on either layer: Chrome promotes them
				   while they fade on its own, and a permanent hint kept a
				   viewport-sized layer (and a scale-pinned popup) composited the
				   whole time the dialog was open, which flashed blank and blurry
				   tiles while pinch-zooming. */
				"fixed inset-0 z-50 bg-black/20 transition-opacity duration-(--duration-modal) ease-entrance starting:opacity-0 data-ending-style:pointer-events-none data-ending-style:opacity-0 data-ending-style:duration-(--duration-menu-exit) data-ending-style:ease-out dark:bg-black/50",
				/* Docked as a phone sheet (the popup carries `phone-sheet`), the scrim
				   runs on the sheet's clock: 450ms in on the settle curve, 300ms out,
				   so it never lifts before the sheet has gone. */
				"max-md:[&:has(~.phone-sheet)]:duration-(--duration-drawer) max-md:[&:has(~.phone-sheet)]:ease-settle max-md:[&:has(~.phone-sheet)]:data-ending-style:duration-(--duration-slow)",
				className,
			)}
			{...props}
		/>
	);
}

function DialogContent({
	className,
	children,
	showCloseButton = true,
	...props
}: React.ComponentProps<typeof DialogPrimitive.Popup> & {
	showCloseButton?: boolean;
}) {
	return (
		<DialogPortal data-slot="dialog-portal">
			<DialogOverlay />
			<DialogPrimitive.Popup
				data-reduced-fade=""
				data-slot="dialog-content"
				className={cn(
					/* The top of the elevation scale (step 4, without its inset
					   lips, so the panel has no edge: --shadow-dialog-flush) on
					   the --card-panel face, so a modal always sits above the menus
					   it opens. The header leaves room for the close key. Motion
					   after Linear's modal: in over 250ms on the entrance curve
					   (fade and settle from the popover scale), out in 100ms. */
					"fixed top-[50%] left-[50%] z-50 grid max-h-[calc(100dvh-2rem)] overflow-y-auto overscroll-contain w-full max-w-[calc(100%-2rem)] translate-x-[-50%] translate-y-[-50%] gap-4 rounded-xl bg-card-panel p-6 shadow-(--shadow-dialog-flush) overscroll-contain outline-none [&>[data-slot=dialog-footer]:empty]:hidden transition-[opacity,scale] duration-(--duration-modal) ease-entrance starting:opacity-0 data-ending-style:pointer-events-none data-ending-style:opacity-0 data-ending-style:duration-(--duration-menu-exit) data-ending-style:ease-out motion-safe:starting:scale-(--scale-popover) motion-safe:data-ending-style:scale-(--scale-popover) sm:max-w-lg",
					className,
				)}
				{...props}
			>
				{children}
				{showCloseButton && (
					/* A real 32px ghost key (44px on phones): the shared focus
					   ring and the same hover as every ghost button, with the
					   key's default 14px glyph. Centred on the title's axis
					   (20 + 16 = 24 + 12); the phone key moves out 6px each way
					   (14 + 22 = 36), so the glyph stays put while the target
					   grows. */
					<DialogPrimitive.Close
						data-slot="dialog-close"
						render={
							<Button
								variant="ghost"
								size="icon-sm"
								data-press="none"
								className="absolute top-5 right-5 text-muted-foreground hover:text-foreground max-md:top-3.5 max-md:right-3.5 max-md:size-11 max-md:rounded-control-lg"
							/>
						}
					>
						<XIcon />
						<span className="sr-only">Close</span>
					</DialogPrimitive.Close>
				)}
			</DialogPrimitive.Popup>
		</DialogPortal>
	);
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			data-slot="dialog-header"
			className={cn(
				/* Room for the close key, set from the header (a class target)
				   rather than the content's `[&>[data-slot=dialog-header]]`: a
				   :has() rule targeting an attribute restyles every element
				   carrying it whenever anything the argument watches changes. */
				"flex flex-col gap-2 text-center sm:text-left [:where([data-slot=dialog-content]):has(>[data-slot=dialog-close])>&]:pr-10",
				className,
			)}
			{...props}
		/>
	);
}

function DialogFooter({
	className,
	showCloseButton = false,
	children,
	...props
}: React.ComponentProps<"div"> & {
	showCloseButton?: boolean;
}) {
	return (
		<div
			data-slot="dialog-footer"
			className={cn(
				/* mt-2: 24px above the actions, more than the 16px within the
				   body, so the footer reads as its own group. Below md the
				   stacked actions take the 48px touch rung, like SheetDialog's. */
				"mt-2 flex flex-col-reverse gap-toolbar max-md:gap-1.5 sm:flex-row sm:justify-end max-md:[&>*]:h-12 max-md:[&>*]:rounded-control-lg",
				className,
			)}
			{...props}
		>
			{children}
			{showCloseButton && (
				<DialogPrimitive.Close
					render={
						<Button variant="ghost" size="sm" className={DIALOG_CANCEL_BUTTON_CLASS}>
							Close
						</Button>
					}
				/>
			)}
		</div>
	);
}

function DialogTitle({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Title>) {
	return (
		<DialogPrimitive.Title
			data-slot="dialog-title"
			className={cn("text-title3 font-semibold text-foreground", className)}
			{...props}
		/>
	);
}

function DialogDescription({
	className,
	...props
}: React.ComponentProps<typeof DialogPrimitive.Description>) {
	return (
		<DialogPrimitive.Description
			data-slot="dialog-description"
			className={cn("text-regular text-muted-foreground", className)}
			{...props}
		/>
	);
}

export {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogOverlay,
	DialogPortal,
	DialogTitle,
	DialogTrigger,
};
