import { useState } from "react";
import { CheckCircleIcon } from "#/components/icons/icons.tsx";
import { Avatar, AvatarFallback, AvatarImage } from "#/components/ui/avatar.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { formatDateTime, formatRelativeTime, initials } from "#/components/video/format.ts";
import { cn } from "#/lib/utils.ts";
import type { VideoView } from "#shared/operations/social.ts";

/* Who has watched this version, in the Info tab's Review section. A 32px property row
   ("Seen by · 3 of 5"), then one row per person who watched: a 20px face,
   the name, and "Watched 80% · 2 hours ago" (or "Watched it all"). People
   who haven't started follow under "Not yet", in muted ink. Long lists
   show the first few and a "Show all" key. */

const FIRST = 6;

function progress(view: VideoView) {
	if (view.completed) return "Watched it all";
	if (view.percentWatched === null) return "Watched some";
	return `Watched ${Math.max(1, Math.round(view.percentWatched * 100))}%`;
}

function Row({ view, muted = false }: { view: VideoView; muted?: boolean }) {
	return (
		<li className="flex h-8 min-w-0 items-center gap-2">
			<Avatar size={20}>
				<AvatarImage src={view.user.avatarUrl ?? undefined} />
				<AvatarFallback>{initials(view.user.name)}</AvatarFallback>
			</Avatar>
			<span
				className={cn(
					"min-w-0 flex-1 truncate text-small",
					muted ? "text-muted-foreground" : "text-foreground",
				)}
			>
				{view.user.name}
			</span>
			{muted ? null : (
				<span className="flex shrink-0 items-center gap-1 text-mini text-muted-foreground tabular-nums">
					{view.completed ? (
						<CheckCircleIcon weight="fill" aria-hidden className="size-3 text-status-ready-ink" />
					) : null}
					{progress(view)}
					{view.lastSeenAt !== null ? (
						<time dateTime={new Date(view.lastSeenAt).toISOString()} title={formatDateTime(view.lastSeenAt)}>
							· {formatRelativeTime(view.lastSeenAt)}
						</time>
					) : null}
				</span>
			)}
		</li>
	);
}

export function SeenBy({
	views,
	status,
}: {
	views: readonly VideoView[] | undefined;
	status: "pending" | "error" | "success";
}) {
	const [all, setAll] = useState(false);
	if (status === "error") return null;
	if (status === "pending" || !views) {
		return (
			<div aria-hidden className="flex h-8 items-center gap-3">
				<Skeleton className="h-3 w-16 rounded-xs" />
				<Skeleton className="ml-auto h-3 w-12 rounded-xs" />
			</div>
		);
	}
	const watched = views
		.filter((view) => view.lastSeenAt !== null)
		.sort((a, b) => (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0));
	const notYet = views.filter((view) => view.lastSeenAt === null);
	const shownWatched = all ? watched : watched.slice(0, FIRST);
	const room = Math.max(0, FIRST - shownWatched.length);
	const shownNotYet = all ? notYet : notYet.slice(0, Math.max(room, 2));
	const hidden = watched.length - shownWatched.length + (notYet.length - shownNotYet.length);

	return (
		<div data-slot="seen-by" className="flex flex-col">
			<div className="flex h-8 min-w-0 items-center gap-3">
				<span className="w-30 shrink-0 truncate text-small text-muted-foreground">Seen by</span>
				<span className="min-w-0 flex-1 truncate text-right text-small text-foreground tabular-nums">
					{views.length === 0 ? "Nobody yet" : `${watched.length} of ${views.length}`}
				</span>
			</div>
			{shownWatched.length > 0 ? (
				<ul aria-label="Watched" className="flex flex-col">
					{shownWatched.map((view) => (
						<Row key={view.user.id} view={view} />
					))}
				</ul>
			) : null}
			{shownNotYet.length > 0 ? (
				<>
					<p className="flex h-6 items-end text-mini font-medium text-muted-foreground">Not yet</p>
					<ul aria-label="Not yet" className="flex flex-col">
						{shownNotYet.map((view) => (
							<Row key={view.user.id} view={view} muted />
						))}
					</ul>
				</>
			) : null}
			{hidden > 0 ? (
				<Button
					variant="text"
					size="inline"
					className="mt-1 w-fit text-mini text-muted-foreground hover:text-foreground"
					onClick={() => setAll(true)}
				>
					Show all {views.length}
				</Button>
			) : null}
		</div>
	);
}
