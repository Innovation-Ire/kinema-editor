import type { ReactNode } from "react";
import { cn } from "#/lib/utils.ts";

/* The optional view toolbar under PageHeader (principle 4): 40px, pinned,
   on the page gutter. Left (`start`) is what you're looking at: segments,
   filter chips. Right (`end`) is how you're looking at it: sort, view.
   Keys in it are size="xs" (28px), and it holds no headings.

   Phones: `start` scrolls sideways inside itself behind a 16px fade on the
   edge that has more, and `end` stays pinned right; the toolbar never wraps
   and never widens the page. */
export function PageToolbar({
	start,
	end,
	label = "View",
	className,
}: {
	start: ReactNode;
	end?: ReactNode;
	/* The toolbar's accessible name. */
	label?: string;
	className?: string;
}) {
	return (
		<div
			data-page-toolbar
			role="toolbar"
			aria-label={label}
			className={cn(
				"relative z-10 flex h-(--toolbar-height) shrink-0 items-center gap-toolbar bg-card px-page-gutter after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:h-(--hairline-width) after:bg-border after:opacity-0 after:transition-opacity after:duration-(--duration-fast) [[data-page-scrolled]_&]:after:opacity-100 max-md:px-page-gutter-phone",
				className,
			)}
		>
			<div
				data-scroll-x
				className="flex min-w-0 flex-1 items-center gap-toolbar self-stretch overflow-x-auto [scrollbar-width:none] max-md:scroll-fade-x max-md:[--scroll-fade-size:16px]"
			>
				{start}
			</div>
			{end ? <div className="flex shrink-0 items-center gap-1">{end}</div> : null}
		</div>
	);
}
