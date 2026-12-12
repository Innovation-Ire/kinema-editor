import { type ComponentProps, type MouseEvent, useRef, useState } from "react";
import { toast } from "sonner";

import { CheckCircleIcon, CopyIcon } from "#/components/icons/icons.tsx";
import { Button } from "#/components/ui/button.tsx";
import { InputGroupButton } from "#/components/ui/input-group.tsx";
import { cn } from "#/lib/utils.ts";

const COPIED_FEEDBACK_MS = 1500;

/* The copy → check swap every copy control shares (the check is the filled
   circle with the tick knocked out): the outgoing glyph
   shrinks to 25%, blurs 4px and fades while the incoming one does the
   reverse, over --duration-slow on the swap curve. Both glyphs stay stacked
   so nothing shifts. Reduced motion keeps only the fade. The check takes
   the label's colour; pass `checkClassName` to tint it. */
export const ICON_SWAP_CLASS =
	"absolute inset-0 size-full transition-[opacity,scale,filter] duration-(--duration-slow) ease-swap motion-reduce:transition-opacity";
export const ICON_SWAP_SHOWN = "scale-100 opacity-100 blur-none";
export const ICON_SWAP_HIDDEN = "opacity-0 motion-safe:scale-25 motion-safe:blur-xs";
const SWAP = ICON_SWAP_CLASS;
const SHOWN = ICON_SWAP_SHOWN;
const HIDDEN = ICON_SWAP_HIDDEN;

export function CopyFeedbackIcon({
	copied,
	className,
	checkClassName,
}: {
	copied: boolean;
	className?: string;
	checkClassName?: string;
}) {
	return (
		<span aria-hidden="true" className={cn("relative inline-grid size-3.5 shrink-0", className)}>
			<CopyIcon data-reduced-fade="" className={cn(SWAP, copied ? HIDDEN : SHOWN)} />
			<CheckCircleIcon
				data-reduced-fade=""
				weight="fill"
				className={cn(SWAP, checkClassName, copied ? SHOWN : HIDDEN)}
			/>
		</span>
	);
}

/** "Copy" whose glyph swaps to a checkmark once the value lands on the
 *  clipboard. The label never changes, so the key never resizes; a polite
 *  live region announces "Copied". `inGroup` renders it as an InputGroup's
 *  own icon key (a value slot's trailing Copy), glyph only, so a copyable
 *  value sits in the same well as a text field. Other button props and the
 *  ref pass through, so a KeyTooltip around it opens. */
export function CopyButton({
	value,
	className,
	variant = "secondary",
	size = "sm",
	inGroup = false,
	"aria-label": ariaLabel,
	onClick,
	...props
}: Omit<ComponentProps<"button">, "value" | "children"> & {
	value: string;
	variant?: "secondary" | "ghost";
	size?: "sm" | "xs";
	inGroup?: boolean;
}) {
	/* Feedback is keyed to the value actually written, so a rotated value
	   (e.g. a webhook token) never shows "Copied" for its predecessor. */
	const [copiedValue, setCopiedValue] = useState<string | null>(null);
	const copied = copiedValue === value;
	const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	/* React 19 ref-callback cleanup clears the pending revert on unmount
	   without a useEffect. Held in lazy state so its identity never changes:
	   a new callback would run the cleanup and cancel the revert early. It
	   sits on the live region, leaving the button's ref to the caller. */
	const [clearTimerOnUnmount] = useState(() => () => () => {
		if (resetTimer.current) clearTimeout(resetTimer.current);
	});
	const latestAttempt = useRef(0);
	function copy(event: MouseEvent<HTMLButtonElement>) {
		onClick?.(event);
		if (event.defaultPrevented) return;
		if (!navigator.clipboard) {
			toast.error("Clipboard is unavailable");
			return;
		}
		const attempt = ++latestAttempt.current;
		const written = value;
		if (resetTimer.current) clearTimeout(resetTimer.current);
		setCopiedValue(null);
		navigator.clipboard.writeText(written).then(
			() => {
				if (attempt !== latestAttempt.current) return;
				setCopiedValue(written);
				resetTimer.current = setTimeout(() => setCopiedValue(null), COPIED_FEEDBACK_MS);
			},
			() => {
				if (attempt !== latestAttempt.current) return;
				toast.error("Couldn’t copy to clipboard");
			},
		);
	}
	if (inGroup) {
		return (
			<InputGroupButton {...props} aria-label={ariaLabel ?? "Copy"} className={className} onClick={copy}>
				<CopyFeedbackIcon copied={copied} className="size-3" />
				<span ref={clearTimerOnUnmount} className="sr-only" aria-live="polite">
					{copied ? "Copied" : ""}
				</span>
			</InputGroupButton>
		);
	}
	return (
		<Button
			{...props}
			type="button"
			variant={variant}
			size={size}
			aria-label={ariaLabel}
			className={className}
			onClick={copy}
		>
			<CopyFeedbackIcon copied={copied} className={size === "xs" ? "size-3" : undefined} />
			<span>Copy</span>
			<span ref={clearTimerOnUnmount} className="sr-only" aria-live="polite">
				{copied ? "Copied" : ""}
			</span>
		</Button>
	);
}
