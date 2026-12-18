import { useQueryClient } from "@tanstack/react-query";
import { Link, useLocation, useMatches, useNavigate } from "@tanstack/react-router";
import { lazy, type ReactNode, Suspense, useEffect, useState } from "react";
import {
	FilmStripIcon,
	GearIcon,
	HouseIcon,
	ListBulletsIcon,
	MagnifyingGlassIcon,
	MenuIcon,
	ScissorsIcon,
	SidebarSimpleIcon,
	TrashIcon,
} from "#/components/icons/icons.tsx";
import { ShortcutSheet } from "#/components/molecules/shortcut-sheet.tsx";
import { UploadStatus } from "#/components/molecules/upload-status.tsx";
import { useSettingsCommands } from "#/components/settings/settings-sections.tsx";
import { CollectionsSection } from "#/components/sidebar/collections-section.tsx";
import { InboxRow } from "#/components/sidebar/inbox-row.tsx";
import { LocalSection } from "#/components/sidebar/local-section.tsx";
import { Button } from "#/components/ui/button.tsx";
import { ShortcutKeys } from "#/components/ui/kbd.tsx";
import { Sheet, SheetContent } from "#/components/ui/sheet.tsx";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import { afterLoad } from "#/lib/after-load.ts";
import { useRegisterCommands } from "#/lib/commands.ts";
import { formatShortcut, shortcutKeycaps, useShortcuts } from "#/lib/shortcuts.ts";
import { isStandalone } from "#/lib/standalone.ts";
import { cn } from "#/lib/utils.ts";
import type { Team, User } from "#shared/contract.ts";
import { FolderTree } from "./folder-tree.tsx";
import { projectIdFromPath, selectsPath, settingsPath, stringoutsPath, teamPath } from "./paths.ts";
import { ShellContext } from "./shell-context.ts";
import { SIDEBAR_ACTION, SIDEBAR_GLYPH, SIDEBAR_ROW, SIDEBAR_ROW_ACTIVE } from "./sidebar-chrome.ts";
import {
	setRailPageExpanded,
	setSidebarCollapsed,
	useRailPageExpanded,
	useSidebarCollapsed,
} from "./sidebar-state.ts";
import { UserMenu } from "./user-menu.tsx";

/* The signed-in frame, in the design system's shell layout: the sidebar on the tray
   floor, and the page in a raised panel beside it. On desktop the sidebar collapses to a 47px rail
   (remembered; `[` toggles it); pages that want the room (staticData
   sidebar: "rail") collapse it on entry and restore it on exit. On phones
   it is a left sheet, and the panel runs edge to edge.

   The panel is the page's: a route that sets staticData.pageHeader renders
   PageHeader and PageBody itself, so the shell adds no bar and no scroller
   of its own. Routes that haven't converted keep the phone bar and the
   shell's scroller.

   The shell owns the global keys (⌘K and / for the palette, ? for the
   shortcut sheet, G then H, L, O or S to go home, to selects, to
   stringouts or to settings) and the palette's "Go to" group, all through
   the registries. Its keys are shell-scoped: a page that binds the same
   key wins it. */

/* The palette (cmdk and its search) is its own chunk, fetched once the
   first page is idle (or on the first ⌘K, if that comes sooner): off the
   first page's critical path, and there long before anyone opens it. */
const CommandPalette = lazy(() =>
	import("./command-palette.tsx").then((module) => ({ default: module.CommandPalette })),
);

const SEARCH_KEYS = "Mod+K";
const SELECTS_KEYS = "G L";
const STRINGOUTS_KEYS = "G O";

export function AppShell({ team, user, children }: { team: Team; user: User; children: ReactNode }) {
	const navigate = useNavigate();
	const matches = useMatches();
	const folderId = useLocation({ select: (location) => projectIdFromPath(location.pathname) });
	const ownsHeader = matches.some((match) => match.staticData.pageHeader === true);
	const railPage = matches.findLast((match) => match.staticData.sidebar === "rail")?.routeId;
	const storedCollapsed = useSidebarCollapsed();
	const railPageExpanded = useRailPageExpanded(railPage);
	const collapsed = railPage ? !railPageExpanded : storedCollapsed;
	const setCollapsed = (next: boolean) => {
		if (railPage) setRailPageExpanded(railPage, !next);
		else setSidebarCollapsed(next);
	};
	useSettingsCommands(team.slug, user.role === "admin");
	const [paletteOpen, setPaletteOpen] = useState(false);
	const [paletteWanted, setPaletteWanted] = useState(false);
	const queryClient = useQueryClient();
	useEffect(
		() =>
			afterLoad(
				() => setPaletteWanted(true),
				() => queryClient.isFetching() > 0,
			),
		[queryClient],
	);
	const [shortcutsOpen, setShortcutsOpen] = useState(false);
	const [navOpen, setNavOpen] = useState(false);
	const home = teamPath(team.slug);
	const settings = settingsPath(team.slug);
	const selects = selectsPath(team.slug);
	const stringouts = stringoutsPath(team.slug);

	const openSearch = () => {
		setNavOpen(false);
		setPaletteOpen(true);
	};

	useShortcuts(
		[
			{
				id: "global.search",
				label: "Search and commands",
				keys: SEARCH_KEYS,
				group: "Global",
				inFields: true,
				run: (event) => {
					event.preventDefault();
					setPaletteOpen((open) => !open);
				},
			},
			{ id: "global.search-slash", label: "Search", keys: "/", group: "Global", run: openSearch },
			{
				id: "global.shortcuts",
				label: "Keyboard shortcuts",
				keys: "?",
				group: "Global",
				run: () => setShortcutsOpen(true),
			},
			{
				id: "global.sidebar",
				label: "Collapse or expand the sidebar",
				keys: "[",
				group: "Global",
				run: () => setCollapsed(!collapsed),
			},
			{
				id: "global.home",
				label: "Go to home",
				keys: "G H",
				group: "Navigation",
				run: () => void navigate({ to: home }),
			},
			{
				id: "global.selects",
				label: "Go to selects",
				keys: SELECTS_KEYS,
				group: "Navigation",
				run: () => void navigate({ to: selects }),
			},
			{
				id: "global.stringouts",
				label: "Go to stringouts",
				keys: STRINGOUTS_KEYS,
				group: "Navigation",
				run: () => void navigate({ to: stringouts }),
			},
			{
				id: "global.settings",
				label: "Go to settings",
				keys: "G S",
				group: "Navigation",
				run: () => void navigate({ to: settings }),
			},
		],
		{ scope: "shell" },
	);

	useRegisterCommands(
		"Go to",
		[
			{
				id: "home",
				label: "Home",
				icon: <HouseIcon className="text-muted-foreground" />,
				shortcut: "G H",
				run: () => void navigate({ to: home }),
			},
			...(isStandalone()
				? [
						{
							id: "editor",
							label: "Editor",
							icon: <FilmStripIcon className="text-muted-foreground" />,
							keywords: ["edit", "sequence", "timeline"],
							run: () =>
								void navigate({
									to: "/t/$teamSlug/editor",
									params: { teamSlug: team.slug },
									search: { project: folderId ?? undefined },
								}),
						},
					]
				: []),
			{
				id: "selects",
				label: "Selects",
				icon: <ScissorsIcon className="text-muted-foreground" />,
				shortcut: SELECTS_KEYS,
				keywords: ["ranges", "clips"],
				run: () => void navigate({ to: selects }),
			},
			{
				id: "stringouts",
				label: "Stringouts",
				icon: <ListBulletsIcon className="text-muted-foreground" />,
				shortcut: STRINGOUTS_KEYS,
				keywords: ["playlist", "reel"],
				run: () => void navigate({ to: stringouts }),
			},
			{
				id: "settings",
				label: "Settings",
				icon: <GearIcon className="text-muted-foreground" />,
				shortcut: "G S",
				run: () => void navigate({ to: settings }),
			},
		],
		{ scope: "global" },
	);

	return (
		<ShellContext value={{ openNavigation: () => setNavOpen(true) }}>
			<div
				className="relative isolate flex h-dvh w-full flex-col overflow-hidden bg-tray md:grid md:gap-x-2.75 md:p-2 [html[data-desktop]:not([data-fullscreen])_&]:md:pt-9"
				style={{
					gridTemplateColumns: `${collapsed ? "var(--sidebar-rail-width)" : "var(--sidebar-width)"} minmax(0, 1fr)`,
				}}
			>
				{/* Kinema Desktop: the macOS window buttons sit in this strip
				   above the panels, and it drags the window. */}
				<div
					aria-hidden="true"
					className="absolute inset-x-0 top-0 hidden h-9 [-webkit-app-region:drag] [html[data-desktop]:not([data-fullscreen])_&]:md:block"
				/>
				<Button
					variant="secondary"
					onClick={() => document.getElementById("main-content")?.focus()}
					className="fixed top-2 left-2 z-50 -translate-y-[200%] focus-visible:translate-y-0"
				>
					Skip to content
				</Button>
				<aside
					aria-label="Sidebar"
					className="hidden min-h-0 min-w-0 flex-col overflow-hidden rounded-2xl bg-sidebar text-sidebar-foreground md:flex"
				>
					<SidebarContent
						team={team}
						user={user}
						collapsed={collapsed}
						onToggleCollapsed={() => setCollapsed(!collapsed)}
						onSearch={openSearch}
					/>
				</aside>
				<main
					id="main-content"
					data-page-frame
					tabIndex={-1}
					className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-clip bg-card outline-none md:rounded-2xl md:hairline md:ring-panel-hairline md:shadow-(--shadow-page-panel)"
				>
					{ownsHeader ? (
						children
					) : (
						<>
							<div className="flex h-12 shrink-0 items-center gap-1 hairline-b inset-ring-hairline px-2 md:hidden">
								<Button
									variant="ghost"
									size="icon"
									aria-label="Open navigation"
									onClick={() => setNavOpen(true)}
								>
									<MenuIcon className="size-4" />
								</Button>
								<span className="min-w-0 flex-1 truncate text-regular font-medium text-foreground">
									{team.name}
								</span>
								<Button variant="ghost" size="icon" aria-label="Search" onClick={openSearch}>
									<MagnifyingGlassIcon className="size-4" />
								</Button>
							</div>
							<div className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain">
								{children}
							</div>
						</>
					)}
				</main>
				<Sheet open={navOpen} onOpenChange={setNavOpen}>
					<SheetContent
						side="left"
						aria-label="Navigation"
						className="w-[85%] bg-sidebar text-sidebar-foreground duration-(--duration-drawer)"
					>
						<SidebarContent
							team={team}
							user={user}
							collapsed={false}
							onSearch={openSearch}
							onNavigate={() => setNavOpen(false)}
						/>
					</SheetContent>
				</Sheet>
				{paletteWanted || paletteOpen ? (
					<Suspense fallback={null}>
						<CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} teamSlug={team.slug} />
					</Suspense>
				) : null}
				<ShortcutSheet open={shortcutsOpen} onOpenChange={setShortcutsOpen} />
			</div>
		</ShellContext>
	);
}

function SidebarContent({
	team,
	user,
	collapsed,
	onToggleCollapsed,
	onSearch,
	onNavigate,
}: {
	team: Team;
	user: User;
	collapsed: boolean;
	onToggleCollapsed?: () => void;
	onSearch: () => void;
	onNavigate?: () => void;
}) {
	const pathname = useLocation({ select: (location) => location.pathname });
	const home = teamPath(team.slug);
	const settings = settingsPath(team.slug);
	const selects = selectsPath(team.slug);
	const stringouts = stringoutsPath(team.slug);
	return (
		<div
			className={cn(
				"flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto overscroll-contain p-2 [scrollbar-width:none]",
				collapsed && "items-center px-1.75",
			)}
		>
			<div className={cn("flex min-w-0 shrink-0 items-center gap-1", collapsed && "flex-col")}>
				<div
					className={cn("flex h-8 min-w-0 flex-1 items-center gap-2.5 px-2.25", collapsed && "hidden")}
					title={team.name}
				>
					<span
						aria-hidden="true"
						className={cn(
							SIDEBAR_GLYPH,
							"grid place-items-center rounded-xs bg-inset text-micro font-semibold text-secondary-foreground shadow-(--shadow-inset)",
						)}
					>
						{team.name.trim().charAt(0).toUpperCase() || "K"}
					</span>
					<span className="min-w-0 truncate text-regular font-semibold text-foreground">{team.name}</span>
				</div>
				{onToggleCollapsed ? (
					<KeyTooltip label={collapsed ? "Expand sidebar" : "Collapse sidebar"} shortcut="[" side="right">
						<Button
							variant="ghost"
							size="icon"
							data-press="none"
							aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
							aria-expanded={!collapsed}
							className={cn(SIDEBAR_ACTION, "size-8")}
							onClick={onToggleCollapsed}
						>
							<SidebarSimpleIcon className={SIDEBAR_GLYPH} />
						</Button>
					</KeyTooltip>
				) : null}
			</div>

			<nav aria-label="Main" className={cn("flex shrink-0 flex-col gap-px", collapsed && "items-center")}>
				<NavRow
					label="Search"
					icon={<MagnifyingGlassIcon className={SIDEBAR_GLYPH} />}
					collapsed={collapsed}
					shortcut={formatShortcut(SEARCH_KEYS)}
					onClick={onSearch}
				>
					<ShortcutKeys {...shortcutKeycaps(SEARCH_KEYS)} size="sm" className="ml-auto max-md:hidden" />
				</NavRow>
				<NavRow
					label="Home"
					icon={<HouseIcon className={SIDEBAR_GLYPH} />}
					collapsed={collapsed}
					to={home}
					active={pathname === home || pathname === `${home}/`}
					onClick={onNavigate}
				/>
				{isStandalone() && (
					<NavRow
						label="Editor"
						icon={<FilmStripIcon className={SIDEBAR_GLYPH} />}
						collapsed={collapsed}
						to={`${home}/editor`}
						search={{ project: projectIdFromPath(pathname) ?? undefined }}
						active={pathname === `${home}/editor` || pathname === `${home}/editor/`}
						onClick={onNavigate}
					/>
				)}
				<InboxRow collapsed={collapsed} onNavigate={onNavigate} />
				<NavRow
					label="Selects"
					icon={<ScissorsIcon className={SIDEBAR_GLYPH} />}
					collapsed={collapsed}
					to={selects}
					shortcut={formatShortcut(SELECTS_KEYS)}
					active={pathname === selects || pathname === `${selects}/`}
					onClick={onNavigate}
				/>
				<NavRow
					label="Stringouts"
					icon={<ListBulletsIcon className={SIDEBAR_GLYPH} />}
					collapsed={collapsed}
					to={stringouts}
					shortcut={formatShortcut(STRINGOUTS_KEYS)}
					active={pathname.startsWith(stringouts)}
					onClick={onNavigate}
				/>
			</nav>

			{collapsed ? null : (
				<FolderTree teamSlug={team.slug} canEdit={user.role !== "viewer"} onNavigate={onNavigate} />
			)}
			{!isStandalone() && <CollectionsSection collapsed={collapsed} onNavigate={onNavigate} />}
			<LocalSection collapsed={collapsed} onNavigate={onNavigate} />

			<div
				className={cn(
					"sticky -bottom-2 mt-auto -mb-2 flex shrink-0 flex-col gap-px bg-sidebar py-2 hairline-t inset-ring-panel-hairline",
					collapsed && "items-center",
				)}
			>
				<UploadStatus collapsed={collapsed} />
				{user.role !== "viewer" ? (
					<NavRow
						label="Recently deleted"
						icon={<TrashIcon className={SIDEBAR_GLYPH} />}
						collapsed={collapsed}
						to={`${home}/trash`}
						active={pathname === `${home}/trash`}
						onClick={onNavigate}
					/>
				) : null}
				<NavRow
					label="Settings"
					icon={<GearIcon className={SIDEBAR_GLYPH} />}
					collapsed={collapsed}
					to={settings}
					active={pathname.startsWith(settings)}
					onClick={onNavigate}
				/>
				<UserMenu user={user} teamSlug={team.slug} collapsed={collapsed} onNavigate={onNavigate} />
			</div>
		</div>
	);
}

/* One sidebar row: a link, or a button when it opens something. In the
   rail it is a 32px icon key with its label in a tooltip. */
function NavRow({
	label,
	icon,
	collapsed,
	to,
	search,
	active = false,
	shortcut,
	onClick,
	children,
}: {
	label: string;
	icon: ReactNode;
	collapsed: boolean;
	to?: string;
	search?: { project?: string };
	active?: boolean;
	/* Shown in the rail's tooltip; the full row shows its own keys. */
	shortcut?: string;
	onClick?: () => void;
	children?: ReactNode;
}) {
	const className = cn(
		SIDEBAR_ROW,
		"w-full justify-start font-normal",
		active && SIDEBAR_ROW_ACTIVE,
		collapsed && "w-8 justify-center px-0",
	);
	const content = (
		<>
			{icon}
			{collapsed ? null : <span className="min-w-0 truncate">{label}</span>}
			{collapsed ? null : children}
		</>
	);
	const row = to ? (
		<Button
			variant="ghost"
			size={null}
			aria-label={collapsed ? label : undefined}
			className={className}
			render={<Link to={to} search={search} aria-current={active ? "page" : undefined} onClick={onClick} />}
		>
			{content}
		</Button>
	) : (
		<Button
			variant="ghost"
			size={null}
			aria-label={collapsed ? label : undefined}
			className={className}
			onClick={onClick}
		>
			{content}
		</Button>
	);
	return collapsed ? (
		<KeyTooltip label={label} shortcut={shortcut} side="right">
			{row}
		</KeyTooltip>
	) : (
		row
	);
}
