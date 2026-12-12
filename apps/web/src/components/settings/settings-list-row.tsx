import { Link } from "@tanstack/react-router";
import { type ReactNode, useId } from "react";
import { DotsThreeIcon } from "#/components/icons/icons.tsx";
import { type MenuItem, MenuItems } from "#/components/molecules/menu-items.tsx";
import { Button } from "#/components/ui/button.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "#/components/ui/dropdown-menu.tsx";
import { cn } from "#/lib/utils.ts";

/* One row of a settings list (API keys, webhooks, deliveries, the audit
   log), sized to the reading width: 52px, two lines (the name in regular
   medium ink, one mini line of facts), then a right-aligned mini column
   ("2 min ago") and a reserved ⋯ slot that shows on hover, focus, touch
   and while its menu is open, so nothing shifts.

   A row is one of: static, a link (`to`: the whole row opens it, the ⋯
   stays its own target), or a disclosure (`detail`: the row expands to a
   mono detail block, 200ms). */
export function SettingsListRow({
	title,
	titleAccessory,
	meta,
	leading,
	aside,
	menu,
	menuLabel,
	to,
	detail,
	expanded = false,
	onExpandedChange,
	muted = false,
}: {
	title: ReactNode;
	/* Mini text or one tag after the title, on the first line. */
	titleAccessory?: ReactNode;
	/* The second line: facts in mini text. */
	meta?: ReactNode;
	/* A 24px avatar or glyph before the text. */
	leading?: ReactNode;
	/* The right-aligned mini column: time, status. */
	aside?: ReactNode;
	menu?: readonly MenuItem[];
	menuLabel?: string;
	to?: string;
	detail?: ReactNode;
	expanded?: boolean;
	onExpandedChange?: (expanded: boolean) => void;
	/* Revoked, off: the text recedes. */
	muted?: boolean;
}) {
	const detailId = useId();
	const body = (
		<>
			{leading ? <span className="flex shrink-0 items-center">{leading}</span> : null}
			<span className="flex min-w-0 flex-1 flex-col gap-0.5 text-left">
				<span className="flex min-w-0 items-center gap-2">
					<span
						className={cn(
							"min-w-0 shrink truncate text-regular font-medium",
							muted ? "text-muted-foreground" : "text-foreground",
						)}
					>
						{title}
					</span>
					{titleAccessory}
				</span>
				{meta ? (
					<span
						className={cn(
							"min-w-0 truncate text-mini",
							muted ? "text-faint-foreground" : "text-muted-foreground",
						)}
					>
						{meta}
					</span>
				) : null}
			</span>
			{aside ? (
				<span className="flex shrink-0 items-center justify-end gap-1.5 text-right text-mini whitespace-nowrap text-muted-foreground tabular-nums">
					{aside}
				</span>
			) : null}
		</>
	);
	const rowClass =
		"flex min-h-13 min-w-0 flex-1 items-center gap-3 py-2 pl-4 max-md:pl-3.5 transition-colors duration-(--duration-fast) ease-out";
	return (
		<div data-settings-row className="group/row flex min-w-0 flex-col">
			<div
				className={cn(
					"relative flex min-w-0 items-center pr-2 has-[[data-row-target]:hover]:bg-state-hover",
					!menu && "pr-4 max-md:pr-3.5",
				)}
			>
				{to ? (
					<Link
						data-row-target
						to={to}
						className={cn(
							rowClass,
							"rounded-none outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus-ring",
						)}
					>
						{body}
					</Link>
				) : detail !== undefined ? (
					<Button
						data-row-target
						variant="ghost"
						size={null}
						aria-expanded={expanded}
						aria-controls={detailId}
						onClick={() => onExpandedChange?.(!expanded)}
						className={cn(
							rowClass,
							"justify-start rounded-none font-normal whitespace-normal hover:bg-transparent focus-visible:-outline-offset-2 focus-visible:bg-transparent",
						)}
					>
						{body}
					</Button>
				) : (
					<div className={rowClass}>{body}</div>
				)}
				{menu ? (
					<div className="flex w-9 shrink-0 justify-end max-md:w-11">
						<DropdownMenu>
							<DropdownMenuTrigger
								render={
									<Button
										variant="ghost"
										size="icon-xs"
										aria-label={menuLabel ?? "Actions"}
										className="text-muted-foreground opacity-0 group-focus-within/row:opacity-100 group-hover/row:opacity-100 focus-visible:opacity-100 data-popup-open:opacity-100 pointer-coarse:opacity-100 max-md:size-10 [&_svg:not([class*='size-'])]:size-4"
									/>
								}
							>
								<DotsThreeIcon weight="bold" />
							</DropdownMenuTrigger>
							<DropdownMenuContent align="end" className="min-w-48">
								<MenuItems items={menu} />
							</DropdownMenuContent>
						</DropdownMenu>
					</div>
				) : null}
			</div>
			{detail !== undefined ? (
				<div
					id={detailId}
					className={cn(
						"grid transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none",
						expanded ? "grid-rows-[1fr]" : "grid-rows-[0fr]",
					)}
				>
					<div className="min-h-0 overflow-hidden" inert={!expanded}>
						<div className="px-4 pb-3 max-md:px-3.5">{detail}</div>
					</div>
				</div>
			) : null}
		</div>
	);
}

/* The expanded detail of a row: label and value pairs in mono. */
export function RowDetail({ items }: { items: readonly { label: string; value: ReactNode }[] }) {
	return (
		<dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 rounded-lg bg-inset px-3 py-2.5 font-mono text-mini">
			{items.map((item) => (
				<div key={item.label} className="contents">
					<dt className="text-muted-foreground">{item.label}</dt>
					<dd className="min-w-0 [overflow-wrap:anywhere] text-foreground">{item.value}</dd>
				</div>
			))}
		</dl>
	);
}
