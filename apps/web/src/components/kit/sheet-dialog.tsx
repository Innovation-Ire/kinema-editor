import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import {
	type ComponentProps,
	type FormEvent,
	type ReactNode,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";

import { XIcon } from "#/components/icons/icons.tsx";
import { AlertDialog, AlertDialogContent } from "#/components/ui/alert-dialog.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Dialog, DialogContent } from "#/components/ui/dialog.tsx";
import { Label } from "#/components/ui/label.tsx";
import { cn } from "#/lib/utils.ts";
import {
	DESTRUCTIVE_TINT_BUTTON_CLASS,
	DIALOG_CANCEL_BUTTON_CLASS,
	DIALOG_PRIMARY_BUTTON_CLASS,
	PHONE_SHEET_CLOSE_CLASS,
	PHONE_SHEET_GRABBER_BAR_CLASS,
	PHONE_SHEET_HEADER_CLASS,
	PHONE_SHEET_TITLE_CLASS,
	SHEET_DIALOG_CLASS,
} from "./sheet-dialog-classes.ts";

/* The one responsive dialog of the redesigns (Paper "Mobile — Sheet dialog"):
   a centred, raised --card-panel card on desktop that docks to the bottom
   edge as a sheet below md — full width, 32px top corners, a grabber, a 44px
   close target and the safe-area inset, with the footer's actions stacked at
   full touch width. Everything that turns a dialog into a phone sheet lives
   here:

   - `SheetDialog`: the whole dialog from props (title, body, Cancel + one
     action). Settings, account and admin flows use it.
   - `SheetDialogContent` / `Header` / `Body` / `Footer`: the same parts for
     dialogs that own their root (a `DialogTrigger`, custom header content).
   - `SHEET_DIALOG_CLASS`: the kit surface for a hand-built
     `DialogContent` / `AlertDialogContent` (ConfirmDialog, custom layouts);
     pair it with `SheetGrabber`.
   - `MOBILE_SHEET_CLASS`: phone-sheet behaviour only, for a stock dialog
     whose desktop look stays as it is. */

/* Three widths: sm for confirms,
   md for forms, lg for pickers and long forms. */
const WIDTH_CLASS = {
	sm: "[--sheet-dialog-width:400px]",
	md: "[--sheet-dialog-width:520px]",
	lg: "[--sheet-dialog-width:720px]",
} as const;

/* Bottom-sheet grabber (decorative, phones only). The first part of the
   phone sheet anatomy (see sheet-dialog-classes.ts). */
export function SheetGrabber({ className }: { className?: string }) {
	return (
		<div
			aria-hidden
			data-slot="sheet-grabber"
			className={cn("flex shrink-0 justify-center pt-2 pb-1 md:hidden", className)}
		>
			<div className={PHONE_SHEET_GRABBER_BAR_CLASS} />
		</div>
	);
}

/* The phone sheet header: grabber, then a 52px row with the title3 title
   and an optional trailing close (render a primitive's Close with
   PHONE_SHEET_CLOSE_CLASS, or SheetHeader's button). Phones only; pass
   `title` as the primitive's Title element when the sheet needs an
   accessible name from it. */
export function PhoneSheetHeader({
	title,
	close,
	className,
}: {
	title?: ReactNode;
	close?: ReactNode;
	className?: string;
}) {
	return (
		<div data-slot="phone-sheet-header" className={cn("flex shrink-0 flex-col md:hidden", className)}>
			<SheetGrabber />
			{title || close ? (
				<div className={PHONE_SHEET_HEADER_CLASS}>
					<div className={PHONE_SHEET_TITLE_CLASS}>{title}</div>
					{close}
				</div>
			) : null}
		</div>
	);
}

/* The dialog surface. Renders inside the caller's Dialog (or AlertDialog,
   with `alert`) root, so callers keep their own open state and triggers. */
export function SheetDialogContent({
	alert = false,
	width = "md",
	className,
	children,
	...props
}: {
	alert?: boolean;
	width?: keyof typeof WIDTH_CLASS;
	className?: string;
	children: ReactNode;
} & Omit<ComponentProps<typeof DialogContent>, "children" | "className">) {
	/* The surface doesn't scroll: SheetDialogBody does, between a header and
	   footer that stay put (max 85% of the viewport on desktop). */
	const surface = cn(
		SHEET_DIALOG_CLASS,
		"overflow-hidden md:max-h-[85dvh] max-md:overflow-hidden",
		WIDTH_CLASS[width],
		className,
	);
	const inner = (
		<>
			<SheetGrabber />
			<DialogPrimitive.Close
				aria-label="Close"
				className={cn(PHONE_SHEET_CLOSE_CLASS, "absolute top-3 right-1.5 z-10 md:hidden")}
			>
				<XIcon />
			</DialogPrimitive.Close>
			{children}
		</>
	);
	return alert ? (
		<AlertDialogContent
			data-slot="sheet-dialog"
			className={surface}
			{...(props as ComponentProps<typeof AlertDialogContent>)}
		>
			{inner}
		</AlertDialogContent>
	) : (
		<DialogContent data-slot="sheet-dialog" showCloseButton={false} className={surface} {...props}>
			{inner}
		</DialogContent>
	);
}

export function SheetDialogHeader({
	title,
	description,
	children,
	className,
}: {
	title?: ReactNode;
	description?: ReactNode;
	/* Custom header content (an entity header) in place of title/description.
	   Pass a visually hidden SheetDialogTitle inside it. */
	children?: ReactNode;
	className?: string;
}) {
	return (
		<div
			data-slot="sheet-dialog-header"
			className={cn(
				"flex flex-col gap-1.5 px-6 pt-6 max-md:gap-1 max-md:px-5 max-md:pt-2 max-md:pr-14",
				className,
			)}
		>
			{children ?? (
				<>
					<SheetDialogTitle>{title}</SheetDialogTitle>
					{description ? (
						<DialogPrimitive.Description className="text-regular text-muted-foreground">
							{description}
						</DialogPrimitive.Description>
					) : null}
				</>
			)}
		</div>
	);
}

/* Works under both Dialog and AlertDialog roots (Base UI shares the part). */
function SheetDialogTitle({ className, children }: { className?: string; children: ReactNode }) {
	return (
		<DialogPrimitive.Title className={cn("text-title3 font-semibold text-foreground", className)}>
			{children}
		</DialogPrimitive.Title>
	);
}

/* The part that scrolls. While its content overflows it carries
   data-overflow, which draws the footer's top hairline. */
export function SheetDialogBody({ className, children }: { className?: string; children: ReactNode }) {
	const ref = useRef<HTMLDivElement>(null);
	const [overflowing, setOverflowing] = useState(false);
	useEffect(() => {
		const body = ref.current;
		if (!body) return;
		const measure = () => setOverflowing(body.scrollHeight > body.clientHeight + 1);
		const observer = new ResizeObserver(measure);
		observer.observe(body);
		for (const child of body.children) observer.observe(child);
		measure();
		return () => observer.disconnect();
	}, []);
	return (
		<div
			ref={ref}
			data-slot="sheet-dialog-body"
			data-overflow={overflowing || undefined}
			className={cn(
				"flex min-h-0 flex-1 flex-col gap-4.5 overflow-y-auto overscroll-contain px-6 pt-5 pb-6 max-md:px-5 max-md:pt-4 max-md:pb-5",
				className,
			)}
		>
			{children}
		</div>
	);
}

/* Footer, always visible under the scrolling body; set off by spacing
   alone, with a hairline above it only while the body overflows:
   `start` (e.g. a Remove key) and `hint` on the left, `children`
   (Cancel then the primary action, in that DOM order) on the right. On a
   phone every action stacks primary-first at full touch width; the hint sits
   above them by default, or last with `hintPlacement="below"`. */
export function SheetDialogFooter({
	start,
	hint,
	hintPlacement = "above",
	className,
	children,
}: {
	start?: ReactNode;
	hint?: ReactNode;
	hintPlacement?: "above" | "below";
	className?: string;
	children: ReactNode;
}) {
	return (
		<div
			data-slot="sheet-dialog-footer"
			className={cn(
				"flex min-h-16 shrink-0 items-center justify-between gap-3 px-6 py-3 [[data-slot=sheet-dialog-body][data-overflow]~&]:hairline-t",
				"max-md:flex-col max-md:items-stretch max-md:gap-2 max-md:px-5 max-md:pt-4 max-md:pb-5",
				className,
			)}
		>
			<div className="flex min-w-0 items-center gap-3 max-md:contents">
				{start ? <div className="flex max-md:order-3">{start}</div> : null}
				{hint ? (
					<div
						className={cn(
							"min-w-0 text-small text-muted-foreground max-md:text-center",
							hintPlacement === "above" ? "max-md:order-first max-md:pb-1" : "max-md:order-last max-md:pt-1",
						)}
					>
						{hint}
					</div>
				) : null}
			</div>
			<div className="flex shrink-0 items-center gap-toolbar max-md:order-2 max-md:flex-col-reverse max-md:items-stretch max-md:gap-1.5 max-md:[&>*]:h-12 max-md:[&>*]:w-full max-md:[&>*]:rounded-control-lg max-md:[&>*]:text-regular">
				{children}
			</div>
		</div>
	);
}

/* Kept for callers that size an action themselves (the footer already does). */
export const SHEET_DIALOG_ACTION = "max-md:h-12 max-md:w-full max-md:rounded-lg";

/* A whole sheet dialog from props: title + consequence, a body, and Cancel
   plus one action. `alert` renders on AlertDialog (no backdrop dismiss,
   role=alertdialog) for destructive confirmations and half-typed reasons.
   `pending` keeps the dialog open while its request is in flight. With
   `submitOnEnter` the body and footer are one <form>, so Enter in a field
   runs the action. */
export function SheetDialog({
	open,
	onOpenChange,
	alert = false,
	title,
	description,
	children,
	confirm,
	confirmLabel,
	onConfirm,
	confirmDisabled = false,
	tone = "primary",
	pending = false,
	submitOnEnter = false,
	cancelLabel = "Cancel",
	cancelDisabled = false,
	footerHint,
	footerHintPlacement = "below",
	width = "md",
	className,
}: {
	open: boolean;
	/* `reason` is "cancel" for the Cancel button, so a caller can tell an
	   explicit discard from a dismiss (outside click, Escape). */
	onOpenChange: (open: boolean, reason?: "cancel") => void;
	alert?: boolean;
	title: ReactNode;
	description?: ReactNode;
	children?: ReactNode;
	/* A custom primary action. Otherwise `confirmLabel` + `onConfirm` render
	   one (the `default` key, or `destructive` by `tone`). */
	confirm?: ReactNode;
	confirmLabel?: ReactNode;
	onConfirm?: () => void;
	confirmDisabled?: boolean;
	tone?: "primary" | "destructive";
	pending?: boolean;
	submitOnEnter?: boolean;
	cancelLabel?: ReactNode;
	cancelDisabled?: boolean;
	/* Quiet line: left of the buttons on desktop, centred under them on
	   phones (or above them with `footerHintPlacement="above"`). */
	footerHint?: ReactNode;
	footerHintPlacement?: "above" | "below";
	width?: keyof typeof WIDTH_CLASS;
	className?: string;
}) {
	const Root = alert ? AlertDialog : Dialog;
	const action = confirm ?? (
		<Button
			type={submitOnEnter ? "submit" : "button"}
			size="sm"
			variant={tone === "destructive" ? "destructive" : "primary"}
			disabled={confirmDisabled || pending}
			aria-busy={pending || undefined}
			onClick={submitOnEnter ? undefined : onConfirm}
			className={tone === "destructive" ? DESTRUCTIVE_TINT_BUTTON_CLASS : DIALOG_PRIMARY_BUTTON_CLASS}
		>
			{confirmLabel}
		</Button>
	);
	const bodyAndFooter = (
		<>
			{children ? <SheetDialogBody>{children}</SheetDialogBody> : <div className="pb-6" />}
			<SheetDialogFooter hint={footerHint} hintPlacement={footerHintPlacement}>
				<Button
					type="button"
					variant="ghost"
					size="sm"
					disabled={cancelDisabled || pending}
					onClick={() => onOpenChange(false, "cancel")}
					className={DIALOG_CANCEL_BUTTON_CLASS}
				>
					{cancelLabel}
				</Button>
				{action}
			</SheetDialogFooter>
		</>
	);
	const submit = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (!confirmDisabled && !pending) onConfirm?.();
	};
	return (
		<Root
			open={open}
			onOpenChange={(next) => {
				/* Never drop a request in flight by dismissing its dialog. */
				if (!next && pending) return;
				onOpenChange(next);
			}}
		>
			<SheetDialogContent alert={alert} width={width} className={className}>
				<SheetDialogHeader title={title} description={description} />
				{submitOnEnter ? (
					<form onSubmit={submit} className="flex min-h-0 flex-1 flex-col">
						{bodyAndFooter}
					</form>
				) : (
					bodyAndFooter
				)}
			</SheetDialogContent>
		</Root>
	);
}

/* One labelled field inside a sheet dialog body. `children` may be a
   render function that receives the generated input id. */
export function SheetDialogField({
	label,
	htmlFor,
	hint,
	trailing,
	children,
}: {
	label: ReactNode;
	htmlFor?: string;
	hint?: ReactNode;
	/* Right of the label ("212 chars"). */
	trailing?: ReactNode;
	children: ReactNode | ((id: string) => ReactNode);
}) {
	const generatedId = useId();
	const id = htmlFor ?? generatedId;
	return (
		<div className="flex min-w-0 flex-col gap-2">
			<div className="flex items-baseline justify-between gap-3">
				<Label htmlFor={id}>{label}</Label>
				{trailing ? <span className="font-mono text-mini text-muted-foreground">{trailing}</span> : null}
			</div>
			{typeof children === "function" ? children(id) : children}
			{hint ? <div className="text-mini text-muted-foreground">{hint}</div> : null}
		</div>
	);
}

/* Input/textarea skin for dialog fields: the 36px default field rung on
   desktop (the same 13px inset as ui/input), 48px on phones (16px text
   there keeps iOS from zooming on focus). */
export const SHEET_DIALOG_INPUT_CLASS = "h-9 rounded-lg px-field-inline max-md:h-12 max-md:px-3.5";
