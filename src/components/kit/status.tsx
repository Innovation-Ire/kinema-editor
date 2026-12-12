import type { ReactNode } from "react";

import { cn } from "#/lib/utils.ts";
import { STATUS_TONE_CLASS, type StatusTone, TONE_INK_CLASS } from "./status-tone.ts";

export type { StatusTone };

/* StatusDot / StatusPill. Tone tokens live in status-tone.ts. */
export function StatusDot({
	tone,
	className,
	label,
}: {
	tone: StatusTone;
	className?: string;
	/* Screen-reader text when the dot stands alone (no adjacent label). */
	label?: string;
}) {
	return (
		<>
			<span
				data-slot="status-dot"
				data-tone={tone}
				aria-hidden
				className={cn(
					STATUS_TONE_CLASS[tone],
					"inline-block size-1.5 shrink-0 rounded-full bg-(--tone)",
					className,
				)}
			/>
			{label ? <span className="sr-only">{label}</span> : null}
		</>
	);
}

export function StatusPill({
	tone,
	dot = false,
	size = "md",
	children,
	className,
}: {
	tone: StatusTone;
	/* Leading dot — for plan/account state ("● Active"), not for row tags. */
	dot?: boolean;
	/* sm is the inline tag beside a mono key id ("Current", "Retiring"). */
	size?: "sm" | "md";
	children: ReactNode;
	className?: string;
}) {
	return (
		<span
			data-slot="status-pill"
			data-tone={tone}
			className={cn(
				STATUS_TONE_CLASS[tone],
				"inline-flex w-fit shrink-0 items-center gap-1.5 font-sans font-medium whitespace-nowrap",
				tone === "neutral" ? "bg-foreground/8 text-muted-foreground" : [TONE_INK_CLASS, "bg-(--tone)/12"],
				/* One silhouette with Badge: a 20 pill, a 16 tag with 4px corners
				   (a pill that small reads as a blob), height from the ladder,
				   never from padding plus line-height. */
				"rounded-full py-0",
				size === "sm" ? "h-4 rounded-xs px-1.5 text-micro leading-none" : "h-5 px-2 text-micro",
				className,
			)}
		>
			{dot ? <StatusDot tone={tone} /> : null}
			{children}
		</span>
	);
}
