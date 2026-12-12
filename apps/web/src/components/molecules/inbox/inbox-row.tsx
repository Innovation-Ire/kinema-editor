import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { formatFullDate, formatShortDate } from "#/components/folders/format.ts";
import { EnvelopeSimpleIcon, EyeIcon } from "#/components/icons/icons.tsx";
import { Avatar, AvatarFallback, AvatarImage } from "#/components/ui/avatar.tsx";
import { Button } from "#/components/ui/button.tsx";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import { initials } from "#/components/video/format.ts";
import { cn } from "#/lib/utils.ts";

/* One notification in the inbox: 64px, a fixed 8px slot for the unread dot, the
   actor's 32px avatar (or the system glyph), the one-line title (“Ana
   mentioned you on Launch film v3”, font-medium while unread), the comment
   or change in text-mini below, and the age right-aligned.

   - The title is the row's link (its ::after covers the row): it opens the
     moment and the page marks it read.
   - Hover or focus shows the read/unread key in a reserved 28px slot, so
     nothing shifts; it always shows on touch. The page binds U to it.
   - Selected (the keyboard's row): bg-state-selected. */

export type InboxRowActor = { name: string; avatarUrl: string | null } | null;

export function InboxRow({
	id,
	actor,
	glyph,
	title,
	body,
	createdAt,
	unread,
	href,
	selected = false,
	onOpen,
	onToggleRead,
}: {
	id: string;
	actor: InboxRowActor;
	/* Shown in the avatar's place when no person did it (a QC run). */
	glyph?: ReactNode;
	title: string;
	body: string;
	createdAt: number;
	unread: boolean;
	href: string;
	selected?: boolean;
	onOpen?: () => void;
	onToggleRead?: () => void;
}) {
	const toggleLabel = unread ? "Mark as read" : "Mark as unread";
	return (
		<li
			data-inbox-row={id}
			data-selected={selected || undefined}
			className={cn(
				"group/inbox relative -mx-2 flex h-16 min-w-0 items-center gap-3 rounded-xl px-2 transition-colors duration-(--duration-fast) ease-out hover:bg-state-hover has-[[data-inbox-link]:focus-visible]:outline-2 has-[[data-inbox-link]:focus-visible]:outline-focus-ring",
				selected && "bg-state-selected hover:bg-state-selected",
			)}
		>
			<span className="flex w-2 shrink-0 justify-center">
				{unread ? (
					<>
						<span aria-hidden className="size-2 rounded-full bg-info" />
						<span className="sr-only">Unread:</span>
					</>
				) : null}
			</span>
			{actor ? (
				<Avatar size={32}>
					<AvatarImage src={actor.avatarUrl ?? undefined} />
					<AvatarFallback>{initials(actor.name)}</AvatarFallback>
				</Avatar>
			) : (
				<span
					aria-hidden
					className="grid size-8 shrink-0 place-items-center rounded-full bg-muted text-muted-foreground [&_svg]:size-4"
				>
					{glyph}
				</span>
			)}
			<div className="flex min-w-0 flex-1 flex-col gap-0.5">
				<Link
					to={href}
					data-inbox-link
					onClick={onOpen}
					title={title}
					className={cn(
						"min-w-0 truncate text-regular outline-none after:absolute after:inset-0 after:rounded-xl",
						unread ? "font-medium text-foreground" : "text-secondary-foreground",
					)}
				>
					{title}
				</Link>
				<p className="min-w-0 truncate text-mini text-muted-foreground">{body}</p>
			</div>
			<time
				className="relative shrink-0 text-mini text-muted-foreground tabular-nums"
				dateTime={new Date(createdAt).toISOString()}
				title={formatFullDate(createdAt)}
			>
				{formatShortDate(createdAt)}
			</time>
			<span className="relative z-10 flex w-7 shrink-0 justify-center max-md:w-10">
				{onToggleRead ? (
					<KeyTooltip label={toggleLabel} shortcut="U">
						<Button
							variant="ghost"
							size="icon-xs"
							aria-label={toggleLabel}
							onClick={onToggleRead}
							className="opacity-0 group-hover/inbox:opacity-100 group-focus-within/inbox:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100 max-md:size-10"
						>
							{unread ? <EyeIcon /> : <EnvelopeSimpleIcon />}
						</Button>
					</KeyTooltip>
				) : null}
			</span>
		</li>
	);
}
