"use client";

import { Dialog as SheetPrimitive } from "@base-ui/react/dialog";
import type * as React from "react";
import { useEffect } from "react";
import { XIcon } from "#/components/icons/icons.tsx";
import { SheetGrabber } from "#/components/kit/sheet-dialog.tsx";
import {
	MOBILE_SHEET_BACKDROP_MOTION_CLASS,
	PHONE_SHEET_CLOSE_CLASS,
	PHONE_SHEET_HEADER_CLASS,
	PHONE_SHEET_TITLE_CLASS,
} from "#/components/kit/sheet-dialog-classes.ts";
import { cn } from "#/lib/utils.ts";

/* Side-anchored drawer on the same Base UI Dialog primitive as
   ui/dialog.tsx — used for the mobile navigation panels, where a
   centered modal would cover the content it navigates. */

function Sheet({ ...props }: React.ComponentProps<typeof SheetPrimitive.Root>) {
	return <SheetPrimitive.Root data-slot="sheet" {...props} />;
}

function SheetTrigger({ ...props }: React.ComponentProps<typeof SheetPrimitive.Trigger>) {
	return <SheetPrimitive.Trigger data-slot="sheet-trigger" {...props} />;
}

function SheetClose({ ...props }: React.ComponentProps<typeof SheetPrimitive.Close>) {
	return <SheetPrimitive.Close data-slot="sheet-close" {...props} />;
}

function SheetContent({
	className,
	children,
	side = "left",
	...props
}: React.ComponentProps<typeof SheetPrimitive.Popup> & {
	side?: "left" | "right" | "bottom";
}) {
	return (
		<SheetPrimitive.Portal data-slot="sheet-portal">
			{/* The scrim runs on the panel's clock so both land together: the
			    Drawer recipe (450 in, 300 out) for the bottom sheet, 300/200 for
			    the side panels. */}
			<SheetPrimitive.Backdrop
				data-reduced-fade=""
				data-slot="sheet-overlay"
				className={cn(
					"fixed inset-0 z-50 bg-black/20 dark:bg-black/50",
					side === "bottom"
						? MOBILE_SHEET_BACKDROP_MOTION_CLASS
						: "transition-opacity duration-(--duration-slow) ease-settle data-starting-style:opacity-0 data-ending-style:opacity-0 data-ending-style:duration-(--duration-base)",
				)}
			/>
			<SheetPrimitive.Popup
				data-reduced-fade=""
				data-slot="sheet-content"
				data-side={side}
				className={cn(
					/* An opaque panel on the dialog's surface and shadow (it is just as
					   modal, over the same scrim), sliding on translate alone. Under reduced
					   motion the slide is gated off and the panel cross-fades on the
					   same clock instead, so its exit runs as long as the scrim's and
					   Base UI doesn't unmount the portal mid-fade. */
					"fixed z-50 flex flex-col overscroll-contain bg-card-panel shadow-(--shadow-dialog-flush) outline-none transition-[translate,opacity] ease-settle motion-reduce:data-starting-style:opacity-0 motion-reduce:data-ending-style:opacity-0",
					/* Landscape on a notched phone puts the island on one side; the
					   drawer and any full-height rail step around it. The bottom
					   sheet keeps only the home-indicator inset (styles/global.css). */
					"pointer-coarse:pt-(--kinema-safe-top) pointer-coarse:pb-(--kinema-safe-bottom) pointer-coarse:pl-(--kinema-safe-left)",
					side === "bottom"
						? /* Mobile bottom sheet (Paper "Mobile — Sheet dialog"): full
							   width, 24px top corners, a grabber, capped below the status
							   bar so long lists scroll inside the sheet. */
							"inset-x-0 bottom-0 max-h-[calc(100%-3rem)] rounded-t-3xl duration-(--duration-drawer) motion-safe:data-starting-style:translate-y-full motion-safe:data-ending-style:translate-y-full data-ending-style:duration-(--duration-slow)"
						: "inset-y-0 w-72 max-w-[calc(100%-3rem)] duration-(--duration-slow) data-ending-style:duration-(--duration-base)",
					side === "left" &&
						"left-0 rounded-r-xl motion-safe:data-starting-style:-translate-x-full motion-safe:data-ending-style:-translate-x-full",
					side === "right" &&
						"right-0 rounded-l-xl motion-safe:data-starting-style:translate-x-full motion-safe:data-ending-style:translate-x-full",
					className,
				)}
				{...props}
			>
				{side === "bottom" ? <SheetGrabber className="md:flex" /> : null}
				{children}
			</SheetPrimitive.Popup>
		</SheetPrimitive.Portal>
	);
}

/* Title row of a bottom sheet: the phone sheet anatomy's 52px row (title3
   title, 44px close), under the grabber SheetContent draws. */
function SheetHeader({
	title,
	onClose,
	className,
}: {
	title: React.ReactNode;
	onClose: () => void;
	className?: string;
}) {
	return (
		<div className={cn(PHONE_SHEET_HEADER_CLASS, className)}>
			<SheetPrimitive.Title className={PHONE_SHEET_TITLE_CLASS}>{title}</SheetPrimitive.Title>
			<button type="button" aria-label="Close" onClick={onClose} className={PHONE_SHEET_CLOSE_CLASS}>
				<XIcon />
			</button>
		</div>
	);
}

/**
 * Dismiss an open sheet once the viewport grows past the breakpoint that
 * hides it. Callers that gate their SheetContent with a class like
 * `md:hidden` need this: the class hides the popup but the Backdrop (and
 * the dialog's focus trap / scroll lock) would otherwise survive a
 * mobile→desktop resize and block the page.
 */
function useSheetDismissAbove(query: string, open: boolean, onOpenChange: (open: boolean) => void) {
	useEffect(() => {
		if (!open) return;
		const mq = window.matchMedia(query);
		const sync = () => {
			if (mq.matches) onOpenChange(false);
		};
		sync();
		mq.addEventListener("change", sync);
		return () => mq.removeEventListener("change", sync);
	}, [query, open, onOpenChange]);
}

export { Sheet, SheetClose, SheetContent, SheetHeader, SheetTrigger, useSheetDismissAbove };
