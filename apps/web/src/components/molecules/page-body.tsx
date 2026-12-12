import { type ReactNode, useEffect, useRef } from "react";
import { cn } from "#/lib/utils.ts";

/* The page's one scroll container (principle 4), under PageHeader and the
   optional PageToolbar, which stay pinned.

   - fluid: media pages (home, folders, search). No max width; the page
     gutter on both sides.
   - reading: settings, developer pages, forms. The one reading width
     (--content-reading, 768px), left-aligned so its edge stays on the
     header's gutter.

   24px from the header, 16px under a toolbar, 48px of room at the end
   (112px while a FloatingActionBar shows, so it never covers the last
   row). Sections inside are 32px apart.

   It marks the shell's panel ([data-page-frame]) data-page-scrolled once
   it has scrolled, which fades in the header's (or toolbar's) hairline
   (the after: rule in PageHeader and PageToolbar). */
export function PageBody({
	width,
	children,
	className,
}: {
	width: "fluid" | "reading";
	children: ReactNode;
	className?: string;
}) {
	const ref = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const body = ref.current;
		const frame = body?.closest("[data-page-frame]");
		if (!body || !frame) return;
		const sync = () => frame.toggleAttribute("data-page-scrolled", body.scrollTop > 0);
		sync();
		body.addEventListener("scroll", sync, { passive: true });
		return () => {
			body.removeEventListener("scroll", sync);
			frame.removeAttribute("data-page-scrolled");
		};
	}, []);
	return (
		<div
			ref={ref}
			data-page-body
			className="min-h-0 flex-1 overflow-y-auto overscroll-contain pt-6 [[data-page-toolbar]+&]:pt-4"
		>
			<div
				className={cn(
					"flex w-full flex-col gap-8 px-page-gutter pb-12 [[data-page-frame]:has([data-floating-bar])_&]:pb-28 max-md:px-page-gutter-phone",
					width === "reading" && "max-w-[calc(var(--content-reading)+var(--spacing-page-gutter)*2)]",
					className,
				)}
			>
				{children}
			</div>
		</div>
	);
}
