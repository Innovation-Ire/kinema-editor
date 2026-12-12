import { type KeyboardEvent, type ReactNode, useId, useRef, useState } from "react";

import { XIcon } from "#/components/icons/icons.tsx";
import {
	AlertDialog,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogTitle,
} from "#/components/ui/alert-dialog.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Input } from "#/components/ui/input.tsx";
import { Kbd } from "#/components/ui/kbd.tsx";
import { cn } from "#/lib/utils.ts";
import { SHEET_DIALOG_INPUT_CLASS, SheetGrabber } from "./sheet-dialog.tsx";
import {
	DESTRUCTIVE_TINT_BUTTON_CLASS,
	DIALOG_CANCEL_BUTTON_CLASS,
	DIALOG_PRIMARY_BUTTON_CLASS,
	SHEET_DIALOG_CLASS,
} from "./sheet-dialog-classes.ts";
import { isTypeToConfirmMatch } from "./type-to-confirm.ts";

/* The one confirm dialog (Paper "Confirm dialog family — the pattern"):
   a left-aligned title asked as a question, one plain sentence on what
   happens, the thing being acted on, then a footer with Cancel (quiet)
   and an action named after what it does ("Delete 2 threads", never "OK").

   Three weights:
   - neutral: reversible but wide (archive, stop 25+). The `default`
     commit, focus starts on it, so Enter confirms.
   - destructive: can't be undone (delete, rewind, remove, revoke). The
     tinted `destructive` commit, focus starts on Cancel.
   - type-to-confirm (`confirmationText`): only for deleting an account or a
     workspace. 520 wide; the action unlocks once the name is typed, and
     Enter in the field confirms.

   Built on ui/alert-dialog; docks to a bottom sheet below md. */

export type ConfirmTone = "neutral" | "destructive";

export type ConfirmFact = {
	/* Also the row key — keep labels unique within a list. */
	label: string;
	value: ReactNode;
	/* Render the value in Geist Mono (key prefixes, ids). */
	mono?: boolean;
};

const SUBJECT_FRAME_CLASS = "rounded-lg bg-card inset-ring inset-ring-border/40";

/* Label/value pairs in a recessed, hairline-framed list. */
export function FactList({ facts, className }: { facts: readonly ConfirmFact[]; className?: string }) {
	return (
		<dl
			data-slot="fact-list"
			className={cn("flex flex-col divide-y divide-border/40", SUBJECT_FRAME_CLASS, className)}
		>
			{facts.map((fact) => (
				<div key={fact.label} className="flex items-center justify-between gap-4 px-3.5 py-2.5 text-small">
					<dt className="text-muted-foreground">{fact.label}</dt>
					<dd
						className={cn(
							"m-0 min-w-0 truncate text-right text-foreground",
							fact.mono ? "font-mono text-mini" : "font-medium",
						)}
					>
						{fact.value}
					</dd>
				</div>
			))}
		</dl>
	);
}

/* The object the dialog acts on: an optional status glyph, its name on one
   line, and a mono meta line (repo · branch, url, id). */
export function ConfirmSubject({
	icon,
	title,
	meta,
	trailing,
	className,
}: {
	icon?: ReactNode;
	title: ReactNode;
	meta?: ReactNode;
	trailing?: ReactNode;
	className?: string;
}) {
	return (
		<div
			data-slot="confirm-subject"
			className={cn("flex min-w-0 items-center gap-2.5 px-3 py-2.5", SUBJECT_FRAME_CLASS, className)}
		>
			{icon ? (
				<span className="flex size-4 shrink-0 items-center justify-center [&_svg]:size-4">{icon}</span>
			) : null}
			<div className="flex min-w-0 flex-1 flex-col gap-0.5">
				<div className="truncate text-regular font-medium text-foreground">{title}</div>
				{meta ? <div className="truncate font-mono text-micro text-muted-foreground">{meta}</div> : null}
			</div>
			{trailing ? <div className="shrink-0">{trailing}</div> : null}
		</div>
	);
}

/* Footer hint for actions an undo shortcut reverses: "⌘Z undoes it". */
export function ConfirmUndoHint({
	keys = "⌘Z",
	children = "undoes it",
}: {
	keys?: string;
	children?: ReactNode;
}) {
	return (
		<span className="inline-flex items-center gap-1.5">
			<Kbd>{keys}</Kbd>
			<span className="text-small text-muted-foreground">{children}</span>
		</span>
	);
}

/* "Type <name> to confirm" field. Controlled; pair with isTypeToConfirmMatch
   to gate the destructive button (ConfirmDialog does this for you via
   `confirmationText`). */
export function TypeToConfirm({
	expected,
	value,
	onValueChange,
	onEnter,
	disabled = false,
	className,
}: {
	expected: string;
	value: string;
	onValueChange: (value: string) => void;
	/* Enter in the field (ConfirmDialog confirms when the text matches). */
	onEnter?: () => void;
	/* A blocked dialog shows the field greyed out with the expected text as
	   its placeholder. */
	disabled?: boolean;
	className?: string;
}) {
	const id = useId();
	return (
		<div data-slot="type-to-confirm" className={cn("flex flex-col gap-2", className)}>
			<label
				htmlFor={id}
				className="flex flex-wrap items-baseline gap-x-1.5 text-small text-muted-foreground"
			>
				Type <span className="font-mono text-mini text-foreground">{expected}</span> to confirm
			</label>
			<Input
				id={id}
				value={value}
				onChange={(event) => onValueChange(event.target.value)}
				onKeyDown={(event) => {
					if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
					event.preventDefault();
					onEnter?.();
				}}
				disabled={disabled}
				placeholder={disabled ? expected : undefined}
				autoComplete="off"
				autoCorrect="off"
				autoCapitalize="off"
				spellCheck={false}
				/* The shared field (well, edge, hover, focus, disabled) at the
				   sheet dialogs' field height; mono, as the name is matched
				   character for character. */
				className={cn(SHEET_DIALOG_INPUT_CLASS, "font-mono text-small")}
			/>
		</div>
	);
}

/* The dialog's layout without the dialog: used by ConfirmDialog, and
   renderable inline (`asStatic`) for design review pages. */
export function ConfirmDialogLayout({
	title,
	description,
	subject,
	facts,
	children,
	footerHint,
	actions,
	asStatic = false,
	className,
}: {
	title: ReactNode;
	description?: ReactNode;
	/* The thing being acted on (a ConfirmSubject), right under the copy. */
	subject?: ReactNode;
	facts?: readonly ConfirmFact[];
	/* Extra body content under the facts (TypeToConfirm, SecretReveal, form). */
	children?: ReactNode;
	/* Quiet line at the footer's left ("This can't be undone", ⌘Z undoes it). */
	footerHint?: ReactNode;
	actions: ReactNode;
	/* Render plain headings instead of the AlertDialog title/description
	   parts (which require a dialog context). */
	asStatic?: boolean;
	className?: string;
}) {
	const titleClass = "text-title3 font-semibold text-foreground";
	const descriptionClass = "text-regular text-muted-foreground";
	const hasBody = Boolean(subject) || (facts && facts.length > 0) || children;
	return (
		<div data-slot="confirm-dialog-layout" className={cn("flex flex-col", className)}>
			{/* Sheet grabber, below md only. */}
			{asStatic ? null : <SheetGrabber />}
			<div className="flex items-start justify-between gap-2 px-6 pt-6 max-md:pt-2 max-md:pr-2 max-md:pl-5">
				<div className="flex min-w-0 flex-col gap-1.5 max-md:gap-1 max-md:pt-1.5">
					{asStatic ? (
						<h2 className={titleClass}>{title}</h2>
					) : (
						<AlertDialogTitle className={titleClass}>{title}</AlertDialogTitle>
					)}
					{description ? (
						asStatic ? (
							<p className={descriptionClass}>{description}</p>
						) : (
							<AlertDialogDescription className={descriptionClass}>{description}</AlertDialogDescription>
						)
					) : null}
				</div>
				{asStatic ? null : (
					<AlertDialogCancel
						variant="ghost"
						size="icon"
						aria-label="Close"
						className="size-11 shrink-0 text-muted-foreground md:hidden [&_svg:not([class*='size-'])]:size-[18px]"
					>
						<XIcon />
					</AlertDialogCancel>
				)}
			</div>
			{/* The body and the bare gap without one are SheetDialog's
			    (SheetDialogBody, pb-6), so a confirm sits in the same frame as
			    every other dialog. */}
			{hasBody ? (
				<div className="flex flex-col gap-4.5 px-6 pt-5 pb-6 max-md:px-5 max-md:pt-4 max-md:pb-5">
					{subject}
					{facts && facts.length > 0 ? <FactList facts={facts} /> : null}
					{children}
				</div>
			) : (
				<div className="pb-6" />
			)}
			{/* No separator: the footer is SheetDialogFooter's open band. Below
			    md it is the sheet's stacked action column: the primary on top
			    at touch height, the quiet action under it. */}
			<div className="flex items-center justify-between gap-3 px-6 py-3.5 max-md:flex-col max-md:items-stretch max-md:gap-1.5 max-md:px-5 max-md:pt-3 max-md:pb-6">
				<div className="min-w-0 text-small text-muted-foreground max-md:hidden">{footerHint}</div>
				<div className="flex shrink-0 items-center gap-toolbar max-md:flex-col-reverse max-md:items-stretch max-md:gap-1.5 max-md:[&>*]:h-12 max-md:[&>*]:w-full max-md:[&>*]:rounded-lg max-md:[&>*]:text-regular">
					{actions}
				</div>
			</div>
		</div>
	);
}

/* Footer actions on their own, for dialogs that compose ConfirmDialogLayout
   inside a custom root. */
export function ConfirmActions({
	tone,
	confirmLabel,
	onConfirm,
	disabled = false,
	cancelLabel = "Cancel",
	cancelDisabled = false,
	busy = false,
	focusTarget,
}: {
	tone: ConfirmTone;
	confirmLabel: ReactNode;
	onConfirm: () => void;
	disabled?: boolean;
	cancelLabel?: ReactNode;
	cancelDisabled?: boolean;
	/* The confirm request is in flight: the key keeps its label and reports
	   aria-busy (no pending copy). */
	busy?: boolean;
	/* Which button the dialog focuses first (data-confirm-focus). */
	focusTarget?: "cancel" | "confirm" | "none";
}) {
	const target = focusTarget ?? (tone === "destructive" ? "cancel" : "confirm");
	return (
		<>
			<AlertDialogCancel
				variant="ghost"
				size="sm"
				disabled={cancelDisabled}
				data-confirm-focus={target === "cancel" ? "" : undefined}
				className={DIALOG_CANCEL_BUTTON_CLASS}
			>
				{cancelLabel}
			</AlertDialogCancel>
			<Button
				type="button"
				size="sm"
				variant={tone === "destructive" ? "destructive" : "primary"}
				disabled={disabled}
				aria-busy={busy || undefined}
				data-confirm-focus={target === "confirm" ? "" : undefined}
				onClick={onConfirm}
				className={tone === "destructive" ? DESTRUCTIVE_TINT_BUTTON_CLASS : DIALOG_PRIMARY_BUTTON_CLASS}
			>
				{confirmLabel}
			</Button>
		</>
	);
}

export function ConfirmDialog({
	open,
	onOpenChange,
	title,
	description,
	subject,
	facts,
	children,
	confirmationText,
	confirmLabel,
	onConfirm,
	confirmDisabled = false,
	pending = false,
	tone = "destructive",
	cancelLabel = "Cancel",
	footerHint,
	className,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: ReactNode;
	description?: ReactNode;
	/* The thing being acted on; pass a ConfirmSubject. */
	subject?: ReactNode;
	facts?: readonly ConfirmFact[];
	children?: ReactNode;
	confirmationText?: string;
	confirmLabel: ReactNode;
	onConfirm: () => void;
	confirmDisabled?: boolean;
	pending?: boolean;
	/* "default" is the pre-redesign name for "neutral". */
	tone?: ConfirmTone | "default";
	cancelLabel?: ReactNode;
	footerHint?: ReactNode;
	/* Extra classes for the dialog surface (e.g. the mobile bottom sheet). */
	className?: string;
}) {
	const [typed, setTyped] = useState("");
	const layoutRef = useRef<HTMLDivElement>(null);
	/* Clear the typed confirmation whenever the dialog opens, however it was
	   closed (Cancel, Escape, or the parent flipping `open` after confirming),
	   so a reopened guard always needs retyping. Adjusted during render rather
	   than in an effect so the stale text never paints. */
	const [wasOpen, setWasOpen] = useState(open);
	if (open !== wasOpen) {
		setWasOpen(open);
		if (open) setTyped("");
	}
	const weight: ConfirmTone = tone === "destructive" ? "destructive" : "neutral";
	const guarded = confirmationText !== undefined;
	const matched = !guarded || isTypeToConfirmMatch(typed, confirmationText);
	const disabled = !matched || confirmDisabled || pending;
	const confirm = () => {
		if (!disabled) onConfirm();
	};
	/* Enter confirms from anywhere in the dialog except a focused button
	   (which activates itself) or a multi-line field. */
	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
		const target = event.target as HTMLElement;
		if (target.closest("button, a, textarea, [role='combobox']")) return;
		if (target.closest("[data-slot='type-to-confirm']")) return;
		event.preventDefault();
		confirm();
	};
	return (
		<AlertDialog
			open={open}
			onOpenChange={(next) => {
				/* Never drop a request in flight by dismissing its dialog. */
				if (!next && pending) return;
				onOpenChange(next);
			}}
		>
			<AlertDialogContent
				data-confirm-tone={guarded ? "type-to-confirm" : weight}
				initialFocus={() =>
					guarded ? true : (layoutRef.current?.querySelector<HTMLElement>("[data-confirm-focus]") ?? true)
				}
				onKeyDown={onKeyDown}
				className={cn(
					SHEET_DIALOG_CLASS,
					/* Confirms are the sm dialog (400); type-to-confirm takes md (520). */
					guarded ? "[--sheet-dialog-width:520px]" : "[--sheet-dialog-width:400px]",
					className,
				)}
			>
				<div ref={layoutRef} className="contents">
					<ConfirmDialogLayout
						title={title}
						description={description}
						subject={subject}
						facts={facts}
						footerHint={footerHint ?? (guarded ? "This can’t be undone" : undefined)}
						actions={
							<ConfirmActions
								tone={weight}
								confirmLabel={confirmLabel}
								onConfirm={confirm}
								disabled={disabled}
								cancelLabel={cancelLabel}
								cancelDisabled={pending}
								busy={pending}
								focusTarget={guarded ? "none" : undefined}
							/>
						}
					>
						{/* Only a real body: an array of empty slots is truthy and
						    would open an empty body band above the footer. */}
						{guarded ? (
							<>
								{children}
								<TypeToConfirm
									expected={confirmationText}
									value={typed}
									onValueChange={setTyped}
									onEnter={confirm}
								/>
							</>
						) : (
							children
						)}
					</ConfirmDialogLayout>
				</div>
			</AlertDialogContent>
		</AlertDialog>
	);
}
