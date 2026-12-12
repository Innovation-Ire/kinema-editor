import type { ReactNode } from "react";

import { cn } from "#/lib/utils.ts";

/* Page and section intros for the settings redesigns (Paper "API keys —
   Redesign"). A page header is the one big title on a route; a section header
   sits above each card with a one-line description and, bottom-aligned on the
   right, the section's primary action ("Create key"). */
export function SectionHeader({
	title,
	description,
	badge,
	action,
	level = "section",
	className,
}: {
	/* Optional: under a PageHeader the page's name is already said, so a
	   page-level intro may be just its description and action. */
	title?: ReactNode;
	/* One line. Links inside inherit the underline treatment. */
	description?: ReactNode;
	/* Small trailing tag after the title (e.g. <KitTag>Admins</KitTag>). */
	badge?: ReactNode;
	action?: ReactNode;
	level?: "page" | "section";
	className?: string;
}) {
	const Heading = level === "page" ? "h1" : "h2";
	return (
		<div
			data-slot="section-header"
			className={cn(
				"flex w-full justify-between gap-6",
				level === "page" ? "items-start" : title === undefined ? "items-center" : "items-end",
				className,
			)}
		>
			<div className={cn("flex min-w-0 flex-col", level === "page" ? "gap-2.5" : "gap-1")}>
				{title !== undefined || badge ? (
					<div className="flex min-w-0 items-center gap-2">
						{title !== undefined ? (
							<Heading
								className={cn(
									"font-semibold text-foreground",
									level === "page" ? "text-title1" : "text-large",
								)}
							>
								{title}
							</Heading>
						) : null}
						{badge}
					</div>
				) : null}
				{description ? (
					<p
						data-slot="section-header-description"
						className="text-small text-muted-foreground [&_a]:text-foreground [&_a]:underline [&_a]:decoration-foreground/35 [&_a]:underline-offset-[3px] [&_a:hover]:decoration-foreground"
					>
						{description}
					</p>
				) : null}
			</div>
			{action ? <div className="flex shrink-0 items-center gap-toolbar">{action}</div> : null}
		</div>
	);
}

/* The small tag beside a section title or a row's name ("Admins",
   "Owners only", a skill's source): the small Badge's look, a 20px label on
   the ink at 6% with 4px corners, medium UI text in secondary ink. Sentence
   case: the first letter is raised (callers pass "always", "file match"),
   which needs a block box, hence inline-block with py-0.5 round a micro
   line rather than a flex row. */
export const KIT_TAG_CLASS =
	"inline-block shrink-0 rounded-xs bg-foreground/6 px-1.5 py-0.5 text-micro font-medium whitespace-nowrap text-secondary-foreground first-letter:uppercase";

/* A tag that opens something (a PopoverTrigger: the projects overriding a
   default). The same chip; its fill steps up under the pointer and while
   open, and it takes the keys' focus ring. */
export const KIT_TAG_KEY_CLASS =
	"transition-colors duration-(--duration-fast) ease-out hover:bg-foreground/10 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus-ring data-popup-open:bg-foreground/10 data-popup-open:text-foreground";

export function KitTag({ children, className }: { children: ReactNode; className?: string }) {
	return <span className={cn(KIT_TAG_CLASS, className)}>{children}</span>;
}
