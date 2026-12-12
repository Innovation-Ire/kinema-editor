import {
	type ReactNode,
	startTransition,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { ChatIcon, SlidersHorizontalIcon } from "#/components/icons/icons.tsx";
import { EmptyPanel } from "#/components/molecules/empty-panel.tsx";
import { Button } from "#/components/ui/button.tsx";
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "#/components/ui/dropdown-menu.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { ToggleGroup, ToggleGroupItem } from "#/components/ui/toggle-group.tsx";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import type { CommentPermissions, CommentThread } from "#/components/video/threads.ts";
import { cn } from "#/lib/utils.ts";
import { readAnnotation } from "#shared/annotations.ts";
import type { Comment } from "#shared/contract.ts";
import { type Storyboard, StoryboardContext } from "../player/storyboard-preview.tsx";
import { type CommentActions, CommentThreadRow } from "./comment-row.tsx";

/* The side panel: a 48px
   tab row ("Comments 6" · "Info", and whatever else registers), the active
   tab's toolbar on the right of that row, the tab's body scrolling, and the
   composer pinned at the bottom. Tabs are a registry, so B3 and E add tabs
   (Shots) without editing the shell. Only the active tab is mounted. */

export type PanelTab = {
	id: string;
	label: string;
	/** "Comments 6": open threads. */
	count?: number;
	/** A 6px dot after the label (QC has a warning). */
	badge?: boolean;
	/** Keys in the tab row's right side while this tab is open. */
	toolbar?: ReactNode;
	render: () => ReactNode;
};

export function CommentsPanel({
	tabs,
	tab,
	onTabChange,
	composer,
	chromeHidden = false,
	headerAction,
	className,
}: {
	tabs: readonly PanelTab[];
	tab: string;
	onTabChange: (id: string) => void;
	/** Pinned below the active tab when it supports composition. */
	composer?: ReactNode;
	/** Phones while typing: the tab row steps aside for the keyboard. */
	chromeHidden?: boolean;
	headerAction?: ReactNode;
	className?: string;
}) {
	const active = tabs.find((entry) => entry.id === tab) ?? tabs[0];
	return (
		<section
			aria-label="Comments"
			data-slot="comments-panel"
			className={cn("flex min-h-0 flex-col bg-card text-card-foreground", className)}
		>
			{chromeHidden ? null : (
				<div className="flex h-12 shrink-0 items-center gap-1 pr-2 pl-4 hairline-b">
					<ToggleGroup<string>
						aria-label="Side panel"
						underline
						size="md"
						className="gap-3"
						value={active ? [active.id] : []}
						onValueChange={(next) => {
							const picked = next.find((entry) => entry !== active?.id);
							if (picked) onTabChange(picked);
						}}
					>
						{tabs.map((entry) => (
							<ToggleGroupItem<string> key={entry.id} value={entry.id} className="gap-1.5 text-small">
								{entry.label}
								{entry.count !== undefined ? (
									<span className="text-mini text-muted-foreground tabular-nums">{entry.count}</span>
								) : null}
								{entry.badge ? (
									<span className="size-1.5 rounded-full bg-status-waiting">
										<span className="sr-only">, needs attention</span>
									</span>
								) : null}
							</ToggleGroupItem>
						))}
					</ToggleGroup>
					<div className="flex-1" />
					{active?.toolbar}
					{headerAction}
				</div>
			)}
			<div className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain">
				{active?.render()}
			</div>
			{composer ? (
				<div className="shrink-0 p-3 hairline-t max-md:pb-[max(--spacing(3),env(safe-area-inset-bottom))]">
					{composer}
				</div>
			) : null}
		</section>
	);
}

/* ---- The Comments tab ---------------------------------------------------- */

export type CommentFilterView = "open" | "all" | "resolved" | "mine" | "drawings";
export type CommentSort = "time" | "newest";

const FILTER_LABEL: Record<CommentFilterView, string> = {
	open: "Open",
	all: "All",
	resolved: "Resolved",
	mine: "Mine",
	drawings: "With drawings",
};

export type CommentView = { filter: CommentFilterView; sort: CommentSort; expanded: boolean };

export function useCommentView() {
	const [view, setView] = useState<CommentView>({ filter: "open", sort: "time", expanded: false });
	return [view, setView] as const;
}

const hasDrawing = (thread: CommentThread) =>
	readAnnotation(thread.comment) !== null || thread.replies.some((reply) => readAnnotation(reply) !== null);

/** The threads the list shows, in its order. */
export function viewThreads(threads: readonly CommentThread[], view: CommentView, meId: string | undefined) {
	const shown = threads.filter((thread) => {
		switch (view.filter) {
			case "open":
				return !thread.comment.resolved;
			case "resolved":
				return thread.comment.resolved;
			case "mine":
				return thread.comment.author.id === meId || thread.replies.some((reply) => reply.author.id === meId);
			case "drawings":
				return hasDrawing(thread);
			default:
				return true;
		}
	});
	return view.sort === "newest"
		? [...shown].sort((a, b) => b.comment.createdAt - a.comment.createdAt)
		: shown;
}

/** The filter and ⋯ keys in the tab row. */
export function CommentsToolbar({
	view,
	onViewChange,
	onExport,
	canExport,
}: {
	view: CommentView;
	onViewChange: (view: CommentView) => void;
	onExport: () => void;
	canExport: boolean;
}) {
	return (
		<DropdownMenu>
			<KeyTooltip label="Comment options">
				<DropdownMenuTrigger
					render={
						<Button
							variant="ghost"
							size="icon-sm"
							className="relative max-md:size-11"
							aria-label={`Comment options: ${FILTER_LABEL[view.filter]}`}
						/>
					}
				>
					<SlidersHorizontalIcon className="size-4" />
					{view.filter !== "open" ? (
						<span className="absolute top-1 right-1 size-1.5 rounded-full bg-info" />
					) : null}
				</DropdownMenuTrigger>
			</KeyTooltip>
			<DropdownMenuContent align="end" className="min-w-52">
				<DropdownMenuRadioGroup
					value={view.filter}
					onValueChange={(filter) => onViewChange({ ...view, filter: filter as CommentFilterView })}
				>
					<DropdownMenuLabel>Show</DropdownMenuLabel>
					{(Object.keys(FILTER_LABEL) as CommentFilterView[]).map((filter) => (
						<DropdownMenuRadioItem key={filter} value={filter}>
							{FILTER_LABEL[filter]}
						</DropdownMenuRadioItem>
					))}
				</DropdownMenuRadioGroup>
				<DropdownMenuSeparator />
				<DropdownMenuRadioGroup
					value={view.sort}
					onValueChange={(sort) => onViewChange({ ...view, sort: sort as CommentSort })}
				>
					<DropdownMenuLabel>Sort</DropdownMenuLabel>
					<DropdownMenuRadioItem value="time">By timecode</DropdownMenuRadioItem>
					<DropdownMenuRadioItem value="newest">Newest first</DropdownMenuRadioItem>
				</DropdownMenuRadioGroup>
				<DropdownMenuSeparator />
				<DropdownMenuGroup>
					<DropdownMenuCheckboxItem
						indicator="check"
						checked={view.expanded}
						onCheckedChange={(expanded) => onViewChange({ ...view, expanded })}
					>
						Show replies expanded
					</DropdownMenuCheckboxItem>
					<DropdownMenuItem disabled={!canExport} onClick={onExport}>
						Export CSV
					</DropdownMenuItem>
				</DropdownMenuGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/* The first rows render with the page; the rest follow in small batches
   after it has painted, so opening a video with hundreds of comments
   doesn't hold the click (or a hover preload) on rendering them all. */
const FIRST_ROWS = 20;
const MORE_ROWS = 40;

function RowSkeletons() {
	return (
		<div aria-hidden className="flex flex-col gap-0.5 px-2 py-1">
			{[0, 1, 2].map((row) => (
				<div key={row} className="flex gap-1 px-2 py-2.5">
					<div className="w-7 shrink-0 pt-0.5">
						<Skeleton className="size-5 rounded-full" />
					</div>
					<div className="flex flex-1 flex-col gap-2 pt-1">
						<Skeleton className="h-3 w-1/3 rounded-xs" />
						<Skeleton className="h-3 w-4/5 rounded-xs" />
					</div>
				</div>
			))}
		</div>
	);
}

export function CommentList({
	threads,
	status,
	onRetry,
	selectedId,
	followSelected,
	paintSelection = false,
	expanded,
	filtered,
	frameRate,
	withHours,
	permissions,
	actions,
	storyboard,
	canDraw,
	reactionsFor,
}: {
	/** Already filtered and sorted (viewThreads). */
	threads: readonly CommentThread[];
	status: "pending" | "error" | "success";
	onRetry: () => void;
	selectedId: string | null;
	/** The selection moved with the playhead: keep it in view. */
	followSelected: boolean;
	/** The selection follows a playing video and changes several times a
	 * second: paint the row's highlight only (in the DOM, no re-render of
	 * the rows, no action keys mounting and unmounting). A thread with
	 * replies still gets the full selection, so they open as before. */
	paintSelection?: boolean;
	expanded: boolean;
	/** A filter hides some threads: the empty line says so. */
	filtered: boolean;
	frameRate: number | null;
	withHours: boolean;
	permissions: CommentPermissions;
	actions: CommentActions;
	storyboard?: Storyboard;
	canDraw: boolean;
	reactionsFor?: (comment: Comment) => { bar?: ReactNode; trigger?: ReactNode } | undefined;
}) {
	const selectedIndex = useMemo(
		() => (selectedId ? threads.findIndex((thread) => thread.comment.id === selectedId) : -1),
		[threads, selectedId],
	);
	const [limit, setLimit] = useState(FIRST_ROWS);
	const shownLimit = Math.max(limit, selectedIndex + 10);
	const listRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		if (shownLimit >= threads.length) return;
		const timer = setTimeout(() => startTransition(() => setLimit(shownLimit + MORE_ROWS)), 0);
		return () => clearTimeout(timer);
	}, [shownLimit, threads.length]);

	const selectedThread = selectedIndex >= 0 ? threads[selectedIndex] : undefined;
	const rowSelectedId = paintSelection && !selectedThread?.replies.length ? null : selectedId;
	useLayoutEffect(() => {
		if (!paintSelection || !selectedId) return;
		// The thread's own row comes before its replies, so it is the first match.
		const row = listRef.current?.querySelector(`[data-comment-id="${CSS.escape(selectedId)}"]`);
		row?.setAttribute("data-following", "");
		return () => row?.removeAttribute("data-following");
	}, [paintSelection, selectedId]);

	useLayoutEffect(() => {
		if (!selectedId || !followSelected) return;
		const row = listRef.current?.querySelector(`[data-comment-id="${CSS.escape(selectedId)}"]`);
		row?.scrollIntoView({ block: "nearest" });
	}, [selectedId, followSelected]);

	if (status === "pending") return <RowSkeletons />;
	if (status === "error") {
		return (
			<div className="flex flex-col items-start gap-2 px-4 py-4">
				<p className="text-small text-muted-foreground">Couldn’t load the comments.</p>
				<Button size="xs" variant="secondary" onClick={onRetry}>
					Try again
				</Button>
			</div>
		);
	}
	if (threads.length === 0) {
		return filtered ? (
			<p className="px-4 py-4 text-small text-muted-foreground">No comments match this filter.</p>
		) : (
			<EmptyPanel
				icon={<ChatIcon />}
				title="No comments yet"
				description="Press C to comment on this frame."
			/>
		);
	}
	return (
		<StoryboardContext value={storyboard}>
			<div ref={listRef} className="flex flex-col gap-0.5 px-2 py-1">
				{threads.slice(0, shownLimit).map((thread) => (
					<CommentThreadRow
						key={thread.comment.id}
						thread={thread}
						selected={thread.comment.id === rowSelectedId}
						expanded={expanded}
						frameRate={frameRate}
						withHours={withHours}
						permissions={permissions}
						actions={actions}
						canDraw={canDraw}
						reactionsFor={reactionsFor}
					/>
				))}
			</div>
		</StoryboardContext>
	);
}
