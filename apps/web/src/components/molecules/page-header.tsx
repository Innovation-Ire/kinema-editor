import { Link, useNavigate } from "@tanstack/react-router";
import { Fragment, type ReactNode, useState } from "react";
import { CaretLeftIcon, DotsThreeIcon, MenuIcon, PencilSimpleIcon } from "#/components/icons/icons.tsx";
import { useShell } from "#/components/shell/shell-context.ts";
import { Breadcrumb, BreadcrumbItem, BreadcrumbLink, BreadcrumbList } from "#/components/ui/breadcrumb.tsx";
import { Button } from "#/components/ui/button.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "#/components/ui/dropdown-menu.tsx";
import { Input } from "#/components/ui/input.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { useShortcuts } from "#/lib/shortcuts.ts";
import { useMobileViewport } from "#/lib/use-mobile-viewport.ts";
import { cn } from "#/lib/utils.ts";
import { type MenuItem, MenuItems } from "./menu-items.tsx";
import { UploadsHeaderKey } from "./upload-status.tsx";

/* The one header bar (docs/design/principles.md, principle 4): every page
   renders it as the first child of the panel, and the shell renders nothing
   above it. 48px: the ancestors as crumbs, the page's name as the last one
   (its only title on screen, principle 2), then on the right any status
   chips, at most two keys and the ⋯ menu.

   - Rename is in place: double-click the title, F2, or ⋯ → Rename. Put
     "rename" in `menu` to place that row; with `onRename` and no "rename"
     entry it leads the menu.
   - More than three ancestors collapse the middle into a … crumb that opens
     a menu of them.
   - ⌘[ or ⌥↑ goes to the parent (the last crumb with a link).
   - Phones: one bar. ☰ (the shell's sidebar sheet) on top-level pages, ‹ to
     the parent on deeper ones; the crumbs hide; the title truncates but
     keeps 40% of the bar. The title accessory and status chips move to a
     40px row under the bar that scrolls sideways.
   - The bar carries data-page-header and the title data-page-title for
     docs/design/checks/composition-checks.js. */

export type Crumb = {
	label: string;
	to?: string;
	/* A crumb that opens a menu instead of linking (rarely needed: the
	   collapsed … crumb builds its own). */
	menu?: readonly MenuItem[];
};

export type PageHeaderMenuItem = MenuItem | "rename";

export function PageHeader({
	crumbs = [],
	title,
	onRename,
	renameLabel = "Name",
	titleAccessory,
	status,
	actions,
	menu,
	menuLabel = "More actions",
	phoneBack,
	className,
}: {
	/* Ancestors, root first. The team root is never a crumb (Home is in the
	   sidebar). */
	crumbs?: readonly Crumb[];
	/* The page's name. Undefined while it loads: a skeleton holds its place. */
	title: string | undefined;
	/* Enables rename in place. Resolve when saved; reject to restore the
	   old name (the page reports the error). */
	onRename?: (next: string) => unknown;
	/* The rename field's accessible name: "Folder name". */
	renameLabel?: string;
	/* One chip right after the title: the version switcher, a "Raw" tag. */
	titleAccessory?: ReactNode;
	/* Chips that describe state, left of the keys: review status, presence. */
	status?: ReactNode;
	/* At most two keys, size="sm", at most one primary. */
	actions?: ReactNode;
	/* The ⋯ menu, always last. */
	menu?: readonly PageHeaderMenuItem[];
	menuLabel?: string;
	/* Phones: where ‹ goes. Defaults to the last crumb with a link; `false`
	   shows ☰ instead (a top-level page). */
	phoneBack?: string | false;
	className?: string;
}) {
	const shell = useShell();
	const navigate = useNavigate();
	const isPhone = useMobileViewport();
	const [renaming, setRenaming] = useState(false);
	const [pendingTitle, setPendingTitle] = useState<string | null>(null);
	const shown = pendingTitle ?? title;
	const parent = [...crumbs].reverse().find((crumb) => crumb.to)?.to;
	const back = phoneBack === false ? undefined : (phoneBack ?? parent);
	const canRename = onRename !== undefined && shown !== undefined;

	const startRename = () => {
		if (canRename) setRenaming(true);
	};
	const commitRename = (next: string) => {
		setRenaming(false);
		const name = next.trim();
		if (!onRename || !name || name === shown) return;
		setPendingTitle(name);
		Promise.resolve(onRename(name))
			.catch(() => {})
			.finally(() => setPendingTitle(null));
	};

	useShortcuts([
		{
			id: "page.rename",
			label: "Rename",
			keys: "F2",
			group: "Page",
			enabled: canRename && !renaming,
			run: startRename,
		},
		{
			id: "page.parent",
			label: "Go to the parent",
			keys: ["Mod+[", "Alt+ArrowUp"],
			group: "Navigation",
			enabled: parent !== undefined,
			run: () => {
				if (parent) void navigate({ to: parent });
			},
		},
	]);

	const menuItems: MenuItem[] = [];
	if (menu || canRename) {
		const renameItem: MenuItem = {
			id: "rename",
			label: "Rename",
			icon: <PencilSimpleIcon />,
			shortcut: "F2",
			onSelect: startRename,
		};
		const entries = menu ?? [];
		if (canRename && !entries.includes("rename")) menuItems.push(renameItem);
		for (const entry of entries) {
			if (entry === "rename") {
				if (canRename) menuItems.push(renameItem);
			} else menuItems.push(entry);
		}
	}

	const chips =
		titleAccessory || status ? (
			<>
				{titleAccessory ? <div className="flex shrink-0 items-center">{titleAccessory}</div> : null}
				{status ? <div className="flex shrink-0 items-center gap-toolbar">{status}</div> : null}
			</>
		) : null;

	return (
		<div
			data-page-head
			className={cn(
				"relative z-10 shrink-0 bg-card after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:h-(--hairline-width) after:bg-border after:opacity-0 after:transition-opacity after:duration-(--duration-fast) [[data-page-scrolled]_&]:after:opacity-100 [&:has(+[data-page-toolbar])]:after:opacity-100",
				className,
			)}
		>
			<div
				data-page-header
				className="flex h-(--header-height) min-w-0 items-center gap-toolbar px-page-gutter max-md:gap-1 max-md:px-page-gutter-phone"
			>
				{isPhone ? <PhoneLead back={back} onMenu={shell?.openNavigation} /> : null}
				<div className="flex min-w-0 flex-1 items-center gap-toolbar max-md:min-w-[40%]">
					{/* Crumbs and title share the slashes' rhythm, so the title
					    sits as far from the last slash as each crumb does. */}
					<div className="flex min-w-0 items-center">
						{isPhone ? null : <Crumbs crumbs={crumbs} />}
						{renaming && shown !== undefined ? (
							<Input
								variant="inline"
								aria-label={renameLabel}
								defaultValue={shown}
								maxLength={200}
								autoFocus
								onFocus={(event) => event.currentTarget.select()}
								onBlur={(event) => commitRename(event.currentTarget.value)}
								onKeyDown={(event) => {
									if (event.key === "Enter") {
										event.preventDefault();
										commitRename(event.currentTarget.value);
									}
									if (event.key === "Escape") {
										event.preventDefault();
										setRenaming(false);
									}
								}}
								className="h-8 w-[min(28rem,50vw)] min-w-0 text-regular font-semibold text-foreground"
							/>
						) : shown === undefined ? (
							<Skeleton aria-label="Loading" className="h-3.5 w-30 rounded-sm" />
						) : (
							<h1
								data-page-title
								title={shown}
								onDoubleClick={canRename ? startRename : undefined}
								className="min-w-0 truncate text-regular font-semibold text-foreground"
							>
								{shown}
							</h1>
						)}
					</div>
					{isPhone ? null : chips}
				</div>
				{actions ? <div className="flex shrink-0 items-center gap-toolbar">{actions}</div> : null}
				{/* Phones: uploads in flight show here, the sidebar being in a sheet. */}
				{isPhone && shell ? <UploadsHeaderKey /> : null}
				{menuItems.length > 0 ? (
					<DropdownMenu>
						<DropdownMenuTrigger
							render={
								<Button
									variant="ghost"
									size={isPhone ? "icon-lg" : "icon-sm"}
									aria-label={menuLabel}
									className="shrink-0"
								/>
							}
						>
							<DotsThreeIcon />
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end" className="min-w-52">
							<MenuItems items={menuItems} />
						</DropdownMenuContent>
					</DropdownMenu>
				) : null}
			</div>
			{isPhone && chips ? (
				<div
					data-scroll-x
					className="flex h-(--toolbar-height) items-center gap-toolbar overflow-x-auto px-page-gutter-phone [scrollbar-width:none]"
				>
					{chips}
				</div>
			) : null}
		</div>
	);
}

/* ‹ to the parent, or ☰ for the shell's sidebar sheet on a top-level page.
   Outside the shell (the kitchen) a top-level page has no lead. */
function PhoneLead({ back, onMenu }: { back: string | undefined; onMenu: (() => void) | undefined }) {
	if (back) {
		return (
			<Button
				variant="ghost"
				size="icon-lg"
				aria-label="Back"
				className="-ml-2 shrink-0"
				render={<Link to={back} />}
			>
				<CaretLeftIcon className="size-4" />
			</Button>
		);
	}
	if (!onMenu) return null;
	return (
		<Button
			variant="ghost"
			size="icon-lg"
			aria-label="Open navigation"
			className="-ml-2 shrink-0"
			onClick={onMenu}
		>
			<MenuIcon className="size-4" />
		</Button>
	);
}

/* Ancestors, root first, each followed by a slash. More than three collapse
   to the first, a … menu of the middle ones, and the last two. */
function Crumbs({ crumbs }: { crumbs: readonly Crumb[] }) {
	if (crumbs.length === 0) return null;
	const shown: Crumb[] =
		crumbs.length > 3
			? [
					crumbs[0] as Crumb,
					{
						label: "…",
						menu: crumbs.slice(1, -2).map((crumb) => ({ label: crumb.label, to: crumb.to })),
					},
					...crumbs.slice(-2),
				]
			: [...crumbs];
	return (
		<Breadcrumb className="flex min-w-0 shrink items-center">
			<BreadcrumbList className="gap-0">
				{shown.map((crumb, index) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: crumbs can share a name; their place is their identity
					<Fragment key={`${index}:${crumb.label}`}>
						<BreadcrumbItem className="min-w-0 shrink">
							<CrumbTarget crumb={crumb} />
						</BreadcrumbItem>
						<li role="presentation" aria-hidden="true" className="shrink-0 px-1.5 text-faint-foreground">
							/
						</li>
					</Fragment>
				))}
			</BreadcrumbList>
		</Breadcrumb>
	);
}

function CrumbTarget({ crumb }: { crumb: Crumb }) {
	if (crumb.menu) {
		return (
			<DropdownMenu>
				<DropdownMenuTrigger
					render={
						<Button
							variant="ghost"
							size="xs"
							aria-label={crumb.label === "…" ? "Show hidden folders" : crumb.label}
							className="-mx-1 px-1 text-regular font-normal text-muted-foreground hover:text-foreground"
						/>
					}
				>
					{crumb.label}
				</DropdownMenuTrigger>
				<DropdownMenuContent align="start">
					<MenuItems items={crumb.menu} />
				</DropdownMenuContent>
			</DropdownMenu>
		);
	}
	if (crumb.to) {
		return (
			<BreadcrumbLink
				className="block max-w-48 truncate rounded-xs focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
				render={<Link to={crumb.to} />}
			>
				{crumb.label}
			</BreadcrumbLink>
		);
	}
	return <span className="block max-w-48 truncate">{crumb.label}</span>;
}
