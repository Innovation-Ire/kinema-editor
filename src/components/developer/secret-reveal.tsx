import type { ReactNode } from "react";

import { WarningIcon } from "#/components/icons/icons.tsx";
import { CardBanner } from "#/components/kit/card-list.tsx";
import { ConfirmDialogLayout } from "#/components/kit/confirm-dialog.tsx";
import { SHEET_DIALOG_CLASS } from "#/components/kit/sheet-dialog-classes.ts";
import { AlertDialog, AlertDialogContent } from "#/components/ui/alert-dialog.tsx";
import { Button } from "#/components/ui/button.tsx";
import { CopyButton } from "#/components/ui/copy-button.tsx";
import { cn } from "#/lib/utils.ts";
import type { Snippet } from "./snippets.ts";

/* The one-time secret reveal, a kit pattern: the full
   secret in a recessed mono field with the one bright Copy key, a warning
   that it won't be shown again, and ready-to-paste snippets under it. */

export function SecretField({ secret, label }: { secret: string; label: string }) {
	return (
		<div className="flex h-11 shrink-0 items-center gap-2 rounded-lg bg-inset pr-1.5 pl-3.5 inset-ring inset-ring-border/60 [--corner-child-radius:calc(var(--radius-lg)-var(--spacing)*1.5)]">
			<span className="min-w-0 flex-1 truncate font-mono text-small text-foreground select-all">
				{secret}
			</span>
			<CopyButton value={secret} variant="secondary" aria-label={`Copy ${label}`} />
		</div>
	);
}

/* A titled code block with its own copy key. */
export function CodeBlock({
	label,
	code,
	className,
}: {
	label: ReactNode;
	code: string;
	className?: string;
}) {
	return (
		<div
			className={cn(
				"flex min-w-0 flex-col overflow-clip rounded-xl bg-card inset-ring inset-ring-border/40",
				className,
			)}
		>
			<div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border/40 pr-1 pl-3.5">
				<span className="min-w-0 truncate text-mini font-medium text-muted-foreground">{label}</span>
				<CopyButton
					value={code}
					variant="ghost"
					size="xs"
					aria-label={typeof label === "string" ? `Copy ${label}` : "Copy"}
				/>
			</div>
			<pre className="m-0 overflow-x-auto px-3.5 py-3 font-mono text-mini [overflow-wrap:anywhere] whitespace-pre-wrap text-foreground/80">
				{code}
			</pre>
		</div>
	);
}

export function SecretReveal({
	secret,
	label,
	warning,
	snippets,
	children,
}: {
	secret: string;
	label: string;
	warning: ReactNode;
	snippets?: readonly Snippet[];
	children?: ReactNode;
}) {
	return (
		<div data-slot="secret-reveal" className="flex min-w-0 flex-col gap-4">
			<div className="flex flex-col overflow-clip rounded-xl inset-ring inset-ring-border/40">
				<CardBanner tone="warn" icon={<WarningIcon />} className="border-b-0">
					{warning}
				</CardBanner>
			</div>
			<SecretField secret={secret} label={label} />
			{snippets?.map((snippet) => (
				<CodeBlock key={snippet.id} label={snippet.label} code={snippet.code} />
			))}
			{children}
		</div>
	);
}

/* The dialog around a reveal. It closes only through its action, and the
   secret is gone once it does. */
export function SecretRevealDialog({
	secret,
	title,
	description,
	label,
	warning,
	snippets,
	children,
	onDone,
}: {
	/* Open while set. */
	secret: string | null;
	title: ReactNode;
	description: ReactNode;
	label: string;
	warning: ReactNode;
	snippets?: readonly Snippet[];
	children?: ReactNode;
	onDone: () => void;
}) {
	return (
		<AlertDialog
			open={secret !== null}
			onOpenChange={(open) => {
				if (!open) onDone();
			}}
		>
			<AlertDialogContent className={cn(SHEET_DIALOG_CLASS, "[--sheet-dialog-width:720px]")}>
				<ConfirmDialogLayout
					title={title}
					description={description}
					footerHint="Closing this hides the secret for good"
					actions={
						<Button variant="primary" type="button" size="sm" onClick={onDone}>
							I’ve saved it
						</Button>
					}
				>
					{secret ? (
						<SecretReveal secret={secret} label={label} warning={warning} snippets={snippets}>
							{children}
						</SecretReveal>
					) : null}
				</ConfirmDialogLayout>
			</AlertDialogContent>
		</AlertDialog>
	);
}
