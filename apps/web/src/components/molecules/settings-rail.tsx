import { Link } from "@tanstack/react-router";
import type { KeyboardEvent, ReactNode } from "react";
import { CaretRightIcon } from "#/components/icons/icons.tsx";
import {
	SIDEBAR_GLYPH,
	SIDEBAR_HEADING,
	SIDEBAR_ROW,
	SIDEBAR_ROW_ACTIVE,
} from "#/components/shell/sidebar-chrome.ts";
import { cn } from "#/lib/utils.ts";

/* Settings' section rail. The pages are
   grouped under small headings (Account, Team, Developers) and drawn as
   sidebar rows, so the rail reads as the sidebar's sibling.

   - rail: desktop. 200px (--settings-rail-width) down the left of the
     panel, under the header, with a hairline on its right. Its glyphs and
     headings start on the page gutter, under the header's crumbs. It never moves
     between pages: only the column beside it changes. ↑↓ move between its
     rows while one has focus.
   - list: phones, where /settings is the rail as a page. The same groups
     as 44px rows with a trailing ›; each row pushes its page.

   The caller filters what the viewer may see (admin-only pages). */
export type SettingsRailItem = {
	id: string;
	label: string;
	to: string;
	icon?: ReactNode;
};

export type SettingsRailGroup = {
	heading: string;
	items: readonly SettingsRailItem[];
};

export function SettingsRail({
	groups,
	current,
	variant = "rail",
	label = "Settings",
	className,
}: {
	groups: readonly SettingsRailGroup[];
	/* The open page's id; null on the phone list. */
	current: string | null;
	variant?: "rail" | "list";
	label?: string;
	className?: string;
}) {
	const shown = groups.filter((group) => group.items.length > 0);
	if (variant === "list") {
		return (
			<nav aria-label={label} className={cn("flex flex-col gap-6", className)}>
				{shown.map((group) => (
					<section key={group.heading} aria-label={group.heading} className="flex flex-col">
						<h2 className="flex h-7 items-center text-mini font-medium text-muted-foreground">
							{group.heading}
						</h2>
						{group.items.map((item) => (
							<Link
								key={item.id}
								to={item.to}
								className="-mx-3 flex h-11 min-w-0 items-center gap-3 rounded-lg px-3 text-regular text-foreground transition-colors duration-(--duration-fast) ease-out hover:bg-state-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
							>
								{item.icon ? (
									<span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground [&_svg]:size-4">
										{item.icon}
									</span>
								) : null}
								<span className="min-w-0 flex-1 truncate">{item.label}</span>
								<CaretRightIcon aria-hidden className="size-4 shrink-0 text-faint-foreground" />
							</Link>
						))}
					</section>
				))}
			</nav>
		);
	}
	return (
		<nav
			aria-label={label}
			data-settings-rail
			onKeyDown={moveFocus}
			className={cn(
				"flex w-(--settings-rail-width) shrink-0 flex-col gap-4 overflow-y-auto overscroll-contain border-r border-border py-4 pr-2 pl-page-gutter",
				className,
			)}
		>
			{shown.map((group) => (
				<section key={group.heading} aria-label={group.heading} className="flex flex-col">
					<h2 className={cn(SIDEBAR_HEADING, "-ml-2.25")}>{group.heading}</h2>
					{group.items.map((item) => {
						const active = item.id === current;
						return (
							<Link
								key={item.id}
								to={item.to}
								aria-current={active ? "page" : undefined}
								className={cn(
									SIDEBAR_ROW,
									"-ml-2.25 transition-colors duration-(--duration-fast) ease-out focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus-ring",
									active && SIDEBAR_ROW_ACTIVE,
								)}
							>
								{item.icon ? (
									<span
										className={cn(
											SIDEBAR_GLYPH,
											"flex items-center justify-center [&_svg]:size-4",
											active ? "text-foreground" : "text-muted-foreground",
										)}
									>
										{item.icon}
									</span>
								) : null}
								<span className="min-w-0 truncate">{item.label}</span>
							</Link>
						);
					})}
				</section>
			))}
		</nav>
	);
}

/* ↑↓ (and Home/End) move between the rail's rows; Tab still leaves it. */
function moveFocus(event: KeyboardEvent<HTMLElement>) {
	if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
	const links = [...event.currentTarget.querySelectorAll<HTMLAnchorElement>("a[href]")];
	const index = links.indexOf(document.activeElement as HTMLAnchorElement);
	if (index === -1) return;
	event.preventDefault();
	const next =
		event.key === "Home"
			? 0
			: event.key === "End"
				? links.length - 1
				: (index + (event.key === "ArrowDown" ? 1 : -1) + links.length) % links.length;
	links[next]?.focus();
}
