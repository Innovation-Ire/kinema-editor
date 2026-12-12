import { Link } from "@tanstack/react-router";
import { type ReactNode, useRef, useState } from "react";
import { type MovePayload, startMoveDrag } from "#/components/folders/dnd.ts";
import { formatFullDate, formatShortDate, resolutionLabel } from "#/components/folders/format.ts";
import { ChatCircleIcon, DotsThreeIcon } from "#/components/icons/icons.tsx";
import { StatusDot } from "#/components/kit/status.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Checkbox } from "#/components/ui/checkbox.tsx";
import { armedAtRest, DeferredMount } from "#/components/ui/deferred-mount.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "#/components/ui/dropdown-menu.tsx";
import { versionLabel } from "#/lib/queries/video.ts";
import { formatBytes } from "#/lib/upload/format.ts";
import { cn } from "#/lib/utils.ts";
import type { Video } from "#shared/contract.ts";
import { isPhoto } from "#shared/photos.ts";
import { formatDuration } from "#shared/timecode.ts";
import { MediaStatusChip, ProgressLine, useMediaState } from "./media-status.tsx";
import { MediaThumbnail } from "./media-thumbnail.tsx";
import { useLongPress } from "./media-touch.ts";

/* One video in a MediaGrid:
   a 16:9 thumbnail and two lines of text, with no chrome at rest
   (principle 8).

   - On the thumbnail: duration bottom-right; the version (and look) top
     right when there's more than one; RAW top-left on raw clips; the
     status chip bottom-left only when not ready, with a 2px progress line
     on the bottom edge while bytes move.
   - Hover paints bg-state-hover on a box 8px larger than the content (the
     -m-2 p-2 surface), shows the ⋯ right of the title and the check
     top-left (in the RAW chip's place), and scrubs the storyboard.
   - Selection: the check, ⌘-click, ⇧-click for a run, and on touch a
     long press; once anything is selected, a tap toggles. Selected cards
     take bg-state-selected and keep the check showing.
   - Under (hover: none) the check and ⋯ always show.
   - Draggable onto folders when `drag` is given.

   The whole card is one link (the title's ::after covers it); the check
   and ⋯ sit above it. MediaGrid owns arrow-key focus and `x` to select.

   The ⋯ is a plain button until the pointer or focus first enters the
   card; then its menu mounts (ui/deferred-mount.tsx). A big folder pays
   for one closed menu per card someone has pointed at, not per card. */

export type MediaCardProps = {
	video: Video;
	href: string;
	/* The second line; defaults to "Sam · 4 min ago · 6 open" for cuts,
	   camera · resolution · size for raw clips. */
	meta?: ReactNode;
	/* Variants at the shown version, when more than one ("3 looks"). */
	looks?: number;
	selectable?: boolean;
	selected?: boolean;
	/* Something in the list is selected: checks stay visible and a tap
	   toggles on touch. */
	selecting?: boolean;
	onSelectChange?: (next: boolean, range: boolean) => void;
	/* The ⋯ menu's rows (DropdownMenuItem…, or <MenuItems items={…} />). */
	menu?: ReactNode;
	/* false: a 6px info dot before the title (not watched yet). */
	seen?: boolean;
	qc?: "pass" | "warn" | "fail" | null;
	/* What a drag from the card moves, and how many items that is. */
	drag?: { payload: MovePayload; count: number; fromFolderId?: string | null } | null;
	className?: string;
};

export function MediaCard({
	video,
	href,
	meta,
	looks,
	selectable = false,
	selected = false,
	selecting = false,
	onSelectChange,
	menu,
	seen,
	qc,
	drag,
	className,
}: MediaCardProps) {
	const state = useMediaState(video);
	const thumbRef = useRef<HTMLDivElement>(null);
	const duration = isPhoto(video.codec) ? "Photo" : formatDuration(video.durationSeconds);
	const raw = video.kind === "raw";
	const version = raw
		? null
		: video.versionNumber > 1 || video.variant
			? [versionLabel(video), looks && looks > 1 ? `${looks} looks` : null].filter(Boolean).join(" · ")
			: looks && looks > 1
				? `${looks} looks`
				: null;
	const toggle = (range: boolean) => onSelectChange?.(!selected, range);
	const press = useLongPress(selectable ? () => toggle(false) : undefined, selecting);
	const [menuArmed, setMenuArmed] = useState(armedAtRest);
	const armMenu = menu ? () => setMenuArmed(true) : undefined;
	const moreProps = {
		variant: "ghost",
		size: "icon-xs",
		"data-media-secondary": true,
		"aria-label": `More for ${video.title}`,
		className:
			"opacity-0 group-hover/card:opacity-100 group-focus-within/card:opacity-100 data-popup-open:opacity-100 pointer-coarse:opacity-100",
	} as const;

	return (
		<li
			data-media-item
			data-media-id={video.id}
			data-selected={selected || undefined}
			onPointerEnter={armMenu}
			onFocus={armMenu}
			draggable={drag ? true : undefined}
			onDragStart={
				drag
					? (event) =>
							startMoveDrag(event, drag.payload, video.title, {
								fromFolderId: drag.fromFolderId,
								image: { from: thumbRef.current, count: drag.count },
							})
					: undefined
			}
			className={cn(
				"group/card relative -m-2 flex min-w-0 flex-col gap-2.5 rounded-xl p-2 transition-[background-color] duration-(--duration-fast) ease-out [contain-intrinsic-size:auto_220px] [content-visibility:auto]",
				"hover:bg-state-hover has-[[data-media-focus]:focus-visible]:outline-2 has-[[data-media-focus]:focus-visible]:outline-focus-ring",
				selected && "bg-state-selected hover:bg-state-selected",
				className,
			)}
		>
			<div
				ref={thumbRef}
				className={cn(
					"relative aspect-video overflow-clip rounded-lg outline-1 -outline-offset-1 outline-(--media-outline)",
					state.kind === "failed" && "[&_img]:opacity-40",
				)}
			>
				<MediaThumbnail video={video} scrub />
				{/* Top-left: RAW at rest; the check takes its place on hover,
				    focus, selection and touch. */}
				{raw ? (
					<Chip
						className={cn(
							"top-2 left-2 transition-opacity duration-(--duration-fast) ease-out",
							selectable &&
								(selected || selecting
									? "opacity-0"
									: "group-hover/card:opacity-0 group-focus-within/card:opacity-0 pointer-coarse:opacity-0"),
						)}
					>
						RAW
					</Chip>
				) : null}
				{selectable ? (
					<div
						className={cn(
							"absolute top-2 left-2 z-10 grid size-5 place-items-center rounded-sm bg-card-panel/90 shadow-(--elevation-1) transition-opacity duration-(--duration-fast) ease-out",
							selected || selecting
								? "opacity-100"
								: "pointer-events-none opacity-0 group-hover/card:pointer-events-auto group-hover/card:opacity-100 group-focus-within/card:pointer-events-auto group-focus-within/card:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100",
						)}
					>
						<Checkbox
							checked={selected}
							tabIndex={-1}
							aria-label={`Select ${video.title}`}
							onCheckedChange={(_checked, details) =>
								toggle(Boolean(details.event && "shiftKey" in details.event && details.event.shiftKey))
							}
						/>
					</div>
				) : null}
				{version ? <Chip className="top-2 right-2 max-w-[calc(100%-3.5rem)] truncate">{version}</Chip> : null}
				<div className="absolute right-2 bottom-2 left-2 flex items-end justify-between gap-2">
					<div className="flex min-w-0 items-center gap-1">
						<MediaStatusChip state={state} />
						{qc && qc !== "pass" ? (
							<Chip className={cn("static", qc === "fail" ? "text-destructive-ink" : undefined)}>
								QC {qc === "fail" ? "failed" : "warning"}
							</Chip>
						) : null}
					</div>
					{duration ? <Chip className="static font-mono">{duration}</Chip> : null}
				</div>
				{state.kind === "uploading" && state.fraction !== null ? (
					<ProgressLine value={state.fraction} tone="on-media" className="absolute inset-x-0 bottom-0" />
				) : null}
			</div>
			<div className="flex min-w-0 flex-col gap-1">
				<div className="flex min-w-0 items-center gap-1.5">
					{seen === false ? (
						<>
							<span aria-hidden className="size-1.5 shrink-0 rounded-full bg-info" />
							<span className="sr-only">Not watched yet:</span>
						</>
					) : null}
					<Link
						to={href}
						data-media-focus
						draggable={false}
						title={video.title}
						onClick={(event) => {
							if (!selectable || !onSelectChange) return;
							if (event.metaKey || event.ctrlKey || event.shiftKey) {
								event.preventDefault();
								toggle(event.shiftKey);
							} else if (press.consumeClick()) {
								event.preventDefault();
							}
						}}
						{...press.handlers}
						className="min-w-0 flex-1 truncate text-small font-medium text-foreground outline-none after:absolute after:inset-0 after:rounded-xl"
					>
						{video.title}
					</Link>
					{menu ? (
						<div className="relative z-10 -my-1.5 -mr-1 shrink-0">
							<DeferredMount
								armed={menuArmed}
								onArm={() => setMenuArmed(true)}
								plain={
									<Button {...moreProps} aria-haspopup="menu" data-menu-trigger="" data-press="none">
										<DotsThreeIcon weight="bold" />
									</Button>
								}
							>
								<DropdownMenu>
									<DropdownMenuTrigger render={<Button {...moreProps} />}>
										<DotsThreeIcon weight="bold" />
									</DropdownMenuTrigger>
									<DropdownMenuContent align="end" className="min-w-52">
										{menu}
									</DropdownMenuContent>
								</DropdownMenu>
							</DeferredMount>
						</div>
					) : null}
				</div>
				<div className="flex min-w-0 items-center gap-1.5 text-mini text-muted-foreground">
					{meta ?? <DefaultMeta video={video} />}
				</div>
			</div>
		</li>
	);
}

/* The chip over a picture: duration, version, RAW, status. */
function Chip({ children, className }: { children: ReactNode; className?: string }) {
	return (
		<span
			className={cn(
				"absolute inline-flex h-5 items-center rounded-sm bg-black/70 px-1.5 text-micro font-medium whitespace-nowrap text-white tabular-nums",
				className,
			)}
		>
			{children}
		</span>
	);
}

const WORKFLOW_META: Record<Video["workflowStatus"], { label: string; tone: "ok" | "warn" } | null> = {
	review: null,
	rework: { label: "Needs changes", tone: "warn" },
	done: { label: "Approved", tone: "ok" },
};

function DefaultMeta({ video }: { video: Video }) {
	if (video.kind === "raw") {
		const size = video.source.sizeBytes ?? video.proxy.sizeBytes;
		const parts = [
			video.source.camera?.cameraModel,
			resolutionLabel(video),
			size !== null ? formatBytes(size) : null,
		].filter(Boolean);
		if (parts.length > 0) return <span className="truncate">{parts.join(" · ")}</span>;
	}
	const workflow = video.kind === "cut" ? WORKFLOW_META[video.workflowStatus] : null;
	return (
		<>
			<span className={cn("truncate", (workflow || video.commentCount > 0) && "max-md:hidden")}>
				{video.uploadedBy.name || video.uploadedBy.email}
			</span>
			<span aria-hidden className={workflow || video.commentCount > 0 ? "max-md:hidden" : undefined}>
				·
			</span>
			{/* Above the card link's overlay, so its title shows on hover. */}
			<time
				className={cn("relative shrink-0", workflow && video.commentCount > 0 && "max-md:hidden")}
				dateTime={new Date(video.createdAt).toISOString()}
				title={formatFullDate(video.createdAt)}
			>
				{formatShortDate(video.createdAt, { inline: true })}
			</time>
			{video.commentCount > 0 ? (
				<span
					className="relative flex shrink-0 items-center gap-1 tabular-nums"
					title={`${video.commentCount} comments, ${video.unresolvedCommentCount} open`}
				>
					<ChatCircleIcon aria-hidden className="size-3" />
					{video.unresolvedCommentCount > 0 ? `${video.unresolvedCommentCount} open` : video.commentCount}
				</span>
			) : null}
			{workflow ? (
				<span className="flex shrink-0 items-center gap-1">
					<StatusDot tone={workflow.tone} />
					{workflow.label}
				</span>
			) : null}
		</>
	);
}
