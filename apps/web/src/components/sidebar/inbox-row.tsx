import { Link, useLocation, useNavigate, useParams } from "@tanstack/react-router";
import { TrayIcon } from "#/components/icons/icons.tsx";
import { useInboxLive } from "#/components/inbox/inbox-live.ts";
import { teamPath } from "#/components/shell/paths.ts";
import { SIDEBAR_GLYPH, SIDEBAR_ROW, SIDEBAR_ROW_ACTIVE } from "#/components/shell/sidebar-chrome.ts";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import { useRegisterCommands } from "#/lib/commands.ts";
import { useUnreadCount } from "#/lib/queries/notifications.ts";
import { formatShortcut, useShortcuts } from "#/lib/shortcuts.ts";
import { cn } from "#/lib/utils.ts";

/* The sidebar's Inbox row, under Home:
   TrayIcon, "Inbox", and the unread count as text-micro, right-aligned
   (in the rail, a 6px dot on the glyph). G then I goes there.

   The sidebar is mounted once for good and once more inside the phone's
   navigation sheet while it's open. The permanent copy (no onNavigate)
   owns the page-wide work: the G I shortcut, ⌘K's "Inbox", and the live
   notification stream (inbox-live.ts). */

const KEYS = "G I";

export function inboxPath(teamSlug: string) {
	return `${teamPath(teamSlug)}/inbox`;
}

export function InboxRow({ collapsed, onNavigate }: { collapsed: boolean; onNavigate?: () => void }) {
	const teamSlug = useParams({ strict: false, select: (params) => params.teamSlug }) ?? "";
	const pathname = useLocation({ select: (location) => location.pathname });
	const navigate = useNavigate();
	const unread = useUnreadCount().data ?? 0;
	const href = inboxPath(teamSlug);
	const active = pathname === href;
	const owner = onNavigate === undefined;

	useInboxLive(owner && teamSlug !== "");
	useShortcuts(
		[
			{
				id: "global.inbox",
				label: "Go to inbox",
				keys: KEYS,
				group: "Navigation",
				enabled: owner,
				run: () => void navigate({ to: href }),
			},
		],
		{ scope: "shell" },
	);
	useRegisterCommands(
		"Go to",
		[
			{
				id: "inbox",
				label: "Inbox",
				icon: <TrayIcon className="text-muted-foreground" />,
				shortcut: KEYS,
				hint: unread > 0 ? `${unread} unread` : undefined,
				keywords: ["notifications", "mentions"],
				disabled: !owner,
				run: () => void navigate({ to: href }),
			},
		],
		{ scope: "global" },
	);

	const label = unread > 0 ? `Inbox, ${unread} unread` : "Inbox";
	const row = (
		<Link
			to={href}
			aria-current={active ? "page" : undefined}
			aria-label={collapsed || unread > 0 ? label : undefined}
			onClick={onNavigate}
			className={cn(
				SIDEBAR_ROW,
				"w-full outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus-ring",
				active && SIDEBAR_ROW_ACTIVE,
				collapsed && "w-8 justify-center px-0",
			)}
		>
			<span className="relative">
				<TrayIcon className={SIDEBAR_GLYPH} />
				{collapsed && unread > 0 ? (
					<span aria-hidden className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-info" />
				) : null}
			</span>
			{collapsed ? null : (
				<>
					<span className="min-w-0 flex-1 truncate">Inbox</span>
					{unread > 0 ? (
						<span aria-hidden className="shrink-0 text-micro text-muted-foreground tabular-nums">
							{unread > 99 ? "99+" : unread}
						</span>
					) : null}
				</>
			)}
		</Link>
	);
	return collapsed ? (
		<KeyTooltip label={label} shortcut={formatShortcut(KEYS)} side="right">
			{row}
		</KeyTooltip>
	) : (
		row
	);
}
