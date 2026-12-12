// The notifications inbox: what happened to you, newest first, one 64px
// InboxRow each, at reading width.
//
// - Tabs narrow by what happened: All, Mentions, Replies (replies and new
//   comments on your uploads), Status (new versions, resolved comments,
//   failed QC). "Unread only" is a chip beside them. Both are in the URL.
// - A row opens its moment (the video at `?t=`, the comment open) and
//   marks itself read. U toggles read on the keyboard's row, J/K move,
//   Enter opens. "Mark all read" is the header's one action.
// - New notifications arrive live (inbox-live.ts, mounted by the sidebar's
//   Inbox row) and land at the top.
import { useNavigate } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import { toast } from "sonner";
import {
	BellIcon,
	CheckCircleIcon,
	GearIcon,
	TrayIcon,
	WarningCircleIcon,
} from "#/components/icons/icons.tsx";
import { LoadMoreSentinel } from "#/components/kit/load-more-sentinel.tsx";
import { SegmentedControl } from "#/components/kit/segmented-control.tsx";
import { ToggleChip } from "#/components/kit/toggle-chip.tsx";
import { EmptyPanel } from "#/components/molecules/empty-panel.tsx";
import { InboxRow } from "#/components/molecules/inbox/inbox-row.tsx";
import { PageBody } from "#/components/molecules/page-body.tsx";
import { PageHeader } from "#/components/molecules/page-header.tsx";
import { PageToolbar } from "#/components/molecules/page-toolbar.tsx";
import { settingsPath } from "#/components/shell/paths.ts";
import { PageError } from "#/components/shell/route-states.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import { toastApiError } from "#/lib/api-errors.ts";
import { useMarkRead, useNotifications, useUnreadCount } from "#/lib/queries/notifications.ts";
import { formatShortcut, useShortcuts } from "#/lib/shortcuts.ts";
import { useDocumentTitle } from "#/lib/use-document-title.ts";
import { useMobileViewport } from "#/lib/use-mobile-viewport.ts";
import type { Notification, NotificationType } from "#shared/operations/social.ts";
import { INBOX_TABS, type InboxSearch, type InboxTab } from "./inbox-tabs.ts";

const TAB_LABELS: Record<InboxTab, string> = {
	all: "All",
	mentions: "Mentions",
	replies: "Replies",
	status: "Status",
};
const TAB_TYPES: Record<InboxTab, readonly NotificationType[] | null> = {
	all: null,
	mentions: ["mention"],
	replies: ["reply", "comment_on_upload"],
	status: ["new_version", "comment_resolved", "qc_failed"],
};
const EMPTY_COPY: Record<InboxTab, string> = {
	all: "Mentions, replies and changes to your uploads show up here.",
	mentions: "When someone @mentions you in a comment, it shows up here.",
	replies: "Replies to your comments, and new comments on your uploads, show up here.",
	status: "New versions of cuts you commented on, resolved comments and failed QC show up here.",
};

/* The path (and query) of a notification's web link, on this origin. */
function momentPath(notification: Notification) {
	try {
		const url = new URL(notification.links.web, window.location.origin);
		return `${url.pathname}${url.search}`;
	} catch {
		return "";
	}
}

function systemGlyph(notification: Notification): ReactNode {
	return notification.type === "qc_failed" ? <WarningCircleIcon /> : <BellIcon />;
}

export function InboxPage({
	teamSlug,
	search,
	onSearchChange,
}: {
	teamSlug: string;
	search: InboxSearch;
	onSearchChange: (patch: Partial<InboxSearch>) => void;
}) {
	const tab = search.tab ?? "all";
	const unreadOnly = search.unread === true;
	const navigate = useNavigate();
	const isPhone = useMobileViewport();
	const unreadCount = useUnreadCount().data ?? 0;
	useDocumentTitle(unreadCount > 0 ? `Inbox (${unreadCount})` : "Inbox");

	const list = useNotifications({ unread: unreadOnly, types: TAB_TYPES[tab] });
	const markRead = useMarkRead();
	const notifications = list.data?.pages.flatMap((page) => page.data) ?? [];

	/* The keyboard's row, by id so new arrivals don't move it. */
	const [selectedId, setSelectedId] = useState<string | null>(null);
	const selectedIndex = notifications.findIndex((notification) => notification.id === selectedId);

	const setRead = (ids: string[], read: boolean) =>
		markRead.mutate({ ids, read }, { onError: (error) => toastApiError("Couldn’t update the inbox", error) });

	const open = (notification: Notification) => {
		if (notification.readAt === null) setRead([notification.id], true);
	};

	const markAllRead = () =>
		markRead.mutate(
			{ all: true },
			{
				onSuccess: ({ updated }) => {
					if (updated > 0) toast.success(updated === 1 ? "Marked 1 as read" : `Marked ${updated} as read`);
				},
				onError: (error) => toastApiError("Couldn’t mark everything read", error),
			},
		);

	const move = (delta: number) => {
		if (notifications.length === 0) return;
		const next = notifications[Math.min(Math.max(selectedIndex + delta, 0), notifications.length - 1)];
		if (!next) return;
		setSelectedId(next.id);
		document.querySelector(`[data-inbox-row="${CSS.escape(next.id)}"]`)?.scrollIntoView({ block: "nearest" });
	};
	const selected = selectedIndex >= 0 ? notifications[selectedIndex] : undefined;

	useShortcuts([
		{
			id: "inbox.next",
			label: "Next notification",
			keys: ["J", "ArrowDown"],
			group: "Lists",
			run: () => move(1),
		},
		{
			id: "inbox.prev",
			label: "Previous notification",
			keys: ["K", "ArrowUp"],
			group: "Lists",
			run: () => move(-1),
		},
		{
			id: "inbox.open",
			label: "Open the notification",
			keys: "Enter",
			group: "Lists",
			enabled: selected !== undefined,
			run: () => {
				if (!selected) return;
				open(selected);
				void navigate({ to: momentPath(selected) });
			},
		},
		{
			id: "inbox.toggle-read",
			label: "Mark read or unread",
			keys: "U",
			group: "Lists",
			enabled: selected !== undefined,
			run: () => {
				if (selected) setRead([selected.id], selected.readAt === null);
			},
		},
		{
			id: "inbox.read-all",
			label: "Mark all read",
			keys: "Shift+U",
			group: "Page",
			enabled: unreadCount > 0,
			run: markAllRead,
		},
	]);

	const { hasNextPage, isFetchingNextPage, fetchNextPage } = list;

	let content: ReactNode;
	if (list.isError && notifications.length === 0) {
		content = <PageError error={list.error} retrying={list.isFetching} onRetry={() => void list.refetch()} />;
	} else if (list.isPending) {
		content = <InboxSkeleton />;
	} else if (notifications.length === 0) {
		content = unreadOnly ? (
			<EmptyPanel
				icon={<CheckCircleIcon />}
				title="You’re all caught up"
				description="Nothing unread here."
				action={
					<Button variant="secondary" onClick={() => onSearchChange({ unread: undefined })}>
						Show read notifications
					</Button>
				}
			/>
		) : (
			<EmptyPanel icon={<TrayIcon />} title="Nothing here yet" description={EMPTY_COPY[tab]} />
		);
	} else {
		content = (
			<>
				<ul aria-label="Notifications" className="flex flex-col">
					{notifications.map((notification) => {
						const actorName = notification.actor?.keyName ?? notification.actor?.user.name;
						return (
							<InboxRow
								key={notification.id}
								id={notification.id}
								actor={
									notification.actor && actorName
										? {
												name: actorName,
												avatarUrl: notification.actor.keyName ? null : notification.actor.user.avatarUrl,
											}
										: null
								}
								glyph={systemGlyph(notification)}
								title={notification.title}
								body={notification.body}
								createdAt={notification.createdAt}
								unread={notification.readAt === null}
								href={momentPath(notification)}
								selected={notification.id === selectedId}
								onOpen={() => {
									setSelectedId(notification.id);
									open(notification);
								}}
								onToggleRead={() => setRead([notification.id], notification.readAt === null)}
							/>
						);
					})}
				</ul>
				{/* Older pages load as the end of the list comes into view. */}
				{isFetchingNextPage ? (
					<InboxSkeleton rows={2} />
				) : hasNextPage ? (
					<LoadMoreSentinel onReach={() => void fetchNextPage()} />
				) : null}
			</>
		);
	}

	return (
		<>
			<PageHeader
				title="Inbox"
				phoneBack={false}
				actions={
					<KeyTooltip label="Mark all read" shortcut={formatShortcut("Shift+U")} side="bottom">
						{isPhone ? (
							<Button
								variant="ghost"
								size="icon-lg"
								aria-label="Mark all read"
								disabled={unreadCount === 0}
								onClick={markAllRead}
							>
								<CheckCircleIcon />
							</Button>
						) : (
							<Button variant="ghost" size="sm" disabled={unreadCount === 0} onClick={markAllRead}>
								<CheckCircleIcon />
								Mark all read
							</Button>
						)}
					</KeyTooltip>
				}
				menu={[
					{
						label: "Notification settings",
						icon: <GearIcon />,
						to: `${settingsPath(teamSlug)}/notifications`,
					},
				]}
			/>
			<PageToolbar
				label="Notifications"
				start={
					<>
						<SegmentedControl<InboxTab>
							aria-label="Show"
							size="sm"
							value={tab}
							onValueChange={(next) => onSearchChange({ tab: next === "all" ? undefined : next })}
							options={INBOX_TABS.map((value) => ({ value, label: TAB_LABELS[value] }))}
						/>
						<ToggleChip
							pressed={unreadOnly}
							count={unreadCount > 0 ? unreadCount : undefined}
							onClick={() => onSearchChange({ unread: unreadOnly ? undefined : true })}
						>
							Unread
						</ToggleChip>
					</>
				}
			/>
			<PageBody width="reading">{content}</PageBody>
		</>
	);
}

/* Rows in their exact geometry: dot slot, 32px avatar, two lines, age. */
function InboxSkeleton({ rows = 6 }: { rows?: number }) {
	return (
		<div aria-hidden className="flex flex-col">
			{Array.from({ length: rows }, (_, index) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: static placeholders
				<div key={index} className="flex h-16 items-center gap-3">
					<span className="w-2 shrink-0" />
					<Skeleton className="size-8 shrink-0 rounded-full" />
					<div className="flex min-w-0 flex-1 flex-col gap-2">
						<Skeleton className="h-3.5 w-2/3 rounded-sm" />
						<Skeleton className="h-3 w-1/2 rounded-sm" />
					</div>
					<Skeleton className="h-3 w-10 rounded-sm" />
				</div>
			))}
		</div>
	);
}
