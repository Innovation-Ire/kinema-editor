import type * as React from "react";
import { useRef } from "react";

import { FIELD_EDGE, FIELD_FOCUS, FIELD_READ_ONLY, INLINE_FIELD } from "#/components/ui/input.tsx";
import { cn } from "#/lib/utils.ts";

/* `variant="inline"`: no well, edge, padding, radius or min-height, and the
   type is inherited (see Input's INLINE_FIELD); for a composer whose bar is
   the field, or an editor inside its own card. */
export interface TextareaToken {
	start: number;
	end: number;
	label: string;
	identity: string;
}

/* `caret="brand"`: the native caret in the brand colour, as the command
   palette's. Forced colours keep the system's. */
const BRAND_CARET_FIELD = "caret-brand forced-colors:[caret-color:auto]";

/* People type in their own script, so a field takes its direction from
   its text (dir="auto") unless the caller fixes one: Arabic or Hebrew
   reads right to left. A textarea with dir="auto" resolves each paragraph
   on its own (the UA's unicode-bidi: plaintext), so the token overlay
   lays out the same way to keep marks over the field's text. */
function Textarea({
	caret = "native",
	className,
	dir = "auto",
	variant = "default",
	tokens: providedTokens,
	onSelect,
	onKeyDown,
	onScroll,
	...props
}: React.ComponentProps<"textarea"> & {
	/** "brand" colours the caret as the command palette's. */
	caret?: "native" | "brand";
	variant?: "default" | "inline";
	tokens?: readonly TextareaToken[];
}) {
	const brandCaret = caret === "brand";
	const tokens = providedTokens ?? [];
	const overlayRef = useRef<HTMLDivElement>(null);
	const value = String(props.value ?? "");
	const classes =
		variant === "inline"
			? cn(INLINE_FIELD, "block", brandCaret && BRAND_CARET_FIELD, className)
			: cn(
					"surface-well flex field-sizing-content min-h-16 w-full resize-none rounded-lg px-field-inline py-field-block text-regular placeholder:text-placeholder disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:inset-ring aria-invalid:inset-ring-destructive",
					FIELD_EDGE,
					FIELD_FOCUS,
					FIELD_READ_ONLY,
					brandCaret && BRAND_CARET_FIELD,
					className,
				);
	const field = (
		<textarea
			data-slot="textarea"
			data-variant={variant}
			className={cn(
				classes,
				tokens.length > 0 && "text-transparent!",
				tokens.length > 0 && !brandCaret && "caret-foreground",
			)}
			{...props}
			dir={dir}
			onScroll={(event) => {
				const overlay = overlayRef.current;
				if (overlay) {
					overlay.scrollTop = event.currentTarget.scrollTop;
					overlay.scrollLeft = event.currentTarget.scrollLeft;
				}
				onScroll?.(event);
			}}
			onSelect={(event) => {
				const element = event.currentTarget;
				let start = element.selectionStart;
				let end = element.selectionEnd;
				for (const token of tokens) {
					if (start === end && start > token.start && start < token.end) {
						start = end = start - token.start < token.end - start ? token.start : token.end;
					} else if (start !== end && start < token.end && end > token.start) {
						start = Math.min(start, token.start);
						end = Math.max(end, token.end);
					}
				}
				if (start !== element.selectionStart || end !== element.selectionEnd)
					element.setSelectionRange(start, end);
				onSelect?.(event);
			}}
			onKeyDown={(event) => {
				const element = event.currentTarget;
				if (
					!event.nativeEvent.isComposing &&
					(event.key === "Backspace" ||
						event.key === "Delete" ||
						(!event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey)) &&
					element.selectionStart === element.selectionEnd
				) {
					const caret = element.selectionStart;
					const backward = event.key === "Backspace" || event.key === "ArrowLeft";
					const forward = event.key === "Delete" || event.key === "ArrowRight";
					const token = tokens.find((token) =>
						backward ? caret === token.end : forward && caret === token.start,
					);
					if (token) {
						if (event.key === "Backspace" || event.key === "Delete")
							element.setSelectionRange(token.start, token.end);
						else {
							event.preventDefault();
							const next = backward ? token.start : token.end;
							element.setSelectionRange(next, next);
							return;
						}
					}
				}
				onKeyDown?.(event);
			}}
		/>
	);
	if (!providedTokens) return field;
	return (
		<div className="relative min-w-0 w-full">
			{field}
			<div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
				{/* The overlay is a copy of the field's box, including the caller's
				    max-height and overflow, so it wraps and clips like the field
				    and follows its scroll position. Moving the whole box instead
				    carried its clip edge up with it, blanking every line below
				    the first screenful once a long prompt scrolled. The scrollbar
				    keeps its gutter (so lines wrap at the same width) but is
				    not painted over the field's own. */}
				<div
					ref={overlayRef}
					dir={dir}
					data-slot="textarea-tokens"
					className={cn(
						classes,
						"absolute! block! inset-0 h-full bg-transparent! border-transparent! whitespace-pre-wrap wrap-break-word [scrollbar-color:transparent_transparent]",
						dir === "auto" && "[unicode-bidi:plaintext]",
						tokens.length > 0 ? "text-foreground!" : "text-transparent!",
					)}
				>
					{tokens.map((token, index) => (
						<span key={`${token.start}:${token.identity}`}>
							{value.slice(tokens[index - 1]?.end ?? 0, token.start)}
							<span className="invisible">{value.slice(token.start, token.end - token.label.length)}</span>
							<mark
								data-skill-token={token.identity}
								className="rounded-sm bg-brand/15 text-brand underline decoration-brand/50 underline-offset-2"
							>
								{token.label}
							</mark>
						</span>
					))}
					{value.slice(tokens.at(-1)?.end ?? 0)}
					{/* A field draws an empty last line after a trailing newline;
					    a div needs a character there to scroll as far. */}
					{"\u200b"}
				</div>
			</div>
		</div>
	);
}

export { Textarea };
