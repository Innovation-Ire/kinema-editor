import { AlertDialog as AlertDialogPrimitive } from "@base-ui/react/alert-dialog";
import type * as React from "react";
import {
	DESTRUCTIVE_TINT_BUTTON_CLASS,
	DIALOG_CANCEL_BUTTON_CLASS,
} from "#/components/kit/sheet-dialog-classes.ts";
import { Button } from "#/components/ui/button.tsx";
import { NESTED_DIALOG_SCROLL_PROPS } from "#/components/ui/nested-dialog-scroll.ts";
import { cn } from "#/lib/utils.ts";

function AlertDialog({ ...props }: React.ComponentProps<typeof AlertDialogPrimitive.Root>) {
	return <AlertDialogPrimitive.Root data-slot="alert-dialog" {...props} />;
}

function AlertDialogTrigger({ ...props }: React.ComponentProps<typeof AlertDialogPrimitive.Trigger>) {
	return <AlertDialogPrimitive.Trigger data-slot="alert-dialog-trigger" {...props} />;
}

function AlertDialogPortal({ ...props }: React.ComponentProps<typeof AlertDialogPrimitive.Portal>) {
	return <AlertDialogPrimitive.Portal data-slot="alert-dialog-portal" {...props} />;
}

function AlertDialogOverlay({
	className,
	...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Backdrop>) {
	return (
		<AlertDialogPrimitive.Backdrop
			/* Nested in another dialog (a delete confirmation over Settings),
			   the backdrop must still render above the parent's popup, or
			   clicks beside the alert reach the parent's controls. */
			forceRender
			{...NESTED_DIALOG_SCROLL_PROPS}
			data-reduced-fade=""
			data-slot="alert-dialog-overlay"
			className={cn(
				/* Same clock as the popup (Linear's modal: 250ms in on the entrance
				   curve, 100ms out), and a plain dim with no backdrop blur, which
				   made the fade choppy. A transition (not a
				   keyframe held with fill-mode-forwards) finishes, so Base UI's
				   animation-aware unmount completes and the invisible backdrop never
				   keeps eating clicks after close. */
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

function AlertDialogContent({
	className,
	size = "default",
	...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Popup> & {
	size?: "default" | "sm";
}) {
	return (
		<AlertDialogPortal>
			<AlertDialogOverlay />
			<AlertDialogPrimitive.Popup
				data-reduced-fade=""
				data-slot="alert-dialog-content"
				data-size={size}
				className={cn(
					/* The dialog face and the top elevation step, as ui/dialog. */
					"group/alert-dialog-content fixed top-[50%] left-[50%] z-50 grid max-h-[calc(100dvh-2rem)] overflow-y-auto overscroll-contain w-full max-w-[calc(100%-2rem)] translate-x-[-50%] translate-y-[-50%] gap-4 rounded-xl bg-card-panel p-6 shadow-(--shadow-dialog-flush) transition-[opacity,scale] duration-(--duration-modal) ease-entrance starting:opacity-0 data-ending-style:pointer-events-none data-ending-style:opacity-0 data-ending-style:duration-(--duration-menu-exit) data-ending-style:ease-out motion-safe:starting:scale-(--scale-popover) motion-safe:data-ending-style:scale-(--scale-popover) data-[size=sm]:max-w-xs data-[size=default]:sm:max-w-lg",
					className,
				)}
				{...props}
			/>
		</AlertDialogPortal>
	);
}

function AlertDialogHeader({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			data-slot="alert-dialog-header"
			className={cn(
				"grid grid-rows-[auto_1fr] place-items-center gap-1.5 text-center has-data-[slot=alert-dialog-media]:grid-rows-[auto_auto_1fr] has-data-[slot=alert-dialog-media]:gap-x-6 sm:group-data-[size=default]/alert-dialog-content:place-items-start sm:group-data-[size=default]/alert-dialog-content:text-left sm:group-data-[size=default]/alert-dialog-content:has-data-[slot=alert-dialog-media]:grid-rows-[auto_1fr]",
				className,
			)}
			{...props}
		/>
	);
}

function AlertDialogFooter({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			data-slot="alert-dialog-footer"
			className={cn(
				/* Below md the actions take the 48px touch rung, like
				   SheetDialog's. */
				"mt-2 flex flex-col-reverse gap-2 group-data-[size=sm]/alert-dialog-content:grid group-data-[size=sm]/alert-dialog-content:grid-cols-2 sm:flex-row sm:justify-end max-md:[&>*]:h-12 max-md:[&>*]:rounded-control-lg",
				className,
			)}
			{...props}
		/>
	);
}

function AlertDialogTitle({ className, ...props }: React.ComponentProps<typeof AlertDialogPrimitive.Title>) {
	return (
		<AlertDialogPrimitive.Title
			data-slot="alert-dialog-title"
			className={cn(
				"text-title3 font-semibold text-foreground sm:[:where([data-slot=alert-dialog-content][data-size=default]):has([data-slot=alert-dialog-media])_&]:col-start-2",
				className,
			)}
			{...props}
		/>
	);
}

function AlertDialogDescription({
	className,
	...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Description>) {
	return (
		<AlertDialogPrimitive.Description
			data-slot="alert-dialog-description"
			className={cn("text-regular text-muted-foreground", className)}
			{...props}
		/>
	);
}

function AlertDialogMedia({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			data-slot="alert-dialog-media"
			className={cn(
				/* The empty state's icon media: a 44px inset tile on the lg rung's
				   corner, a 20px glyph in the secondary ink. */
				"mb-2 inline-flex size-11 items-center justify-center rounded-control-lg bg-inset text-secondary-foreground shadow-(--shadow-inset) sm:group-data-[size=default]/alert-dialog-content:row-span-2 *:[svg:not([class*='size-'])]:size-5",
				className,
			)}
			{...props}
		/>
	);
}

/* Base UI's AlertDialog has no Action primitive. The confirming button is a
   plain Button; every consumer drives close via its own controlled state
   (the delete mutations here all preventDefault or setOpen themselves), so
   nothing relies on an implicit close-on-click.

   One confirm grammar with kit/sheet-dialog: 32px keys, the `default`
   commit, a quiet ghost Cancel, and `destructive` as red ink on a red tint,
   never a solid slab. */
function AlertDialogAction({
	className,
	variant = "primary",
	size = "sm",
	...props
}: React.ComponentProps<typeof Button> & Pick<React.ComponentProps<typeof Button>, "variant" | "size">) {
	const destructive = variant === "destructive";
	return (
		<Button
			data-slot="alert-dialog-action"
			variant={variant}
			size={size}
			className={cn(destructive && DESTRUCTIVE_TINT_BUTTON_CLASS, className)}
			{...props}
		/>
	);
}

function AlertDialogCancel({
	className,
	variant = "ghost",
	size = "sm",
	...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Close> &
	Pick<React.ComponentProps<typeof Button>, "variant" | "size">) {
	return (
		<AlertDialogPrimitive.Close
			data-slot="alert-dialog-cancel"
			className={cn(variant === "ghost" && DIALOG_CANCEL_BUTTON_CLASS, className)}
			render={<Button variant={variant} size={size} />}
			{...props}
		/>
	);
}

export {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogMedia,
	AlertDialogOverlay,
	AlertDialogPortal,
	AlertDialogTitle,
	AlertDialogTrigger,
};
