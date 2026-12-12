import { Link } from "@tanstack/react-router";
import { type CSSProperties, type ReactNode, useRef } from "react";
import { type MovePayload, startMoveDrag } from "#/components/folders/dnd.ts";
import {
	formatFullDate,
	formatShortDate,
	formatVideoFormat,
	videoFileName,
} from "#/components/folders/format.ts";
import { ArrowDownIcon, ArrowUpIcon, DotsThreeIcon, FolderIcon } from "#/components/icons/icons.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Checkbox } from "#/components/ui/checkbox.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "#/components/ui/dropdown-menu.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { versionLabel } from "#/lib/queries/video.ts";
import { formatBytes } from "#/lib/upload/format.ts";
import { cn } from "#/lib/utils.ts";
import type { Video } from "#shared/contract.ts";
import { formatDuration } from "#shared/timecode.ts";
import { type FolderCounts, folderCountsLabel } from "./folder-tile.tsx";
import { type MediaKeyHandlers, useMediaKeys } from "./media-keys.ts";
import { MediaStatusGlyph, MediaStatusLabel, mediaStateLabel, useMediaState } from "./media-status.tsx";
import { MediaThumbnail } from "./media-thumbnail.tsx";
import { useLongPress } from "./media-touch.ts";

/* The list view for any mix of folders and videos. One 44px row each: select 24 · thumb 56×32 ·
   Name (title and a text-mini second line) · then the facts columns
   chosen by the page, numbers right-aligned in tabular figures · ⋯ 28.
   A 32px header names the columns; sortable ones sort on click.

   - Folders first, as rows with the folder glyph in the thumb slot.
   - Columns step down with the width: Format and Uploaded by need lg; on
     phones a row is thumb · name (second line "0:30 · 45 MB · 2 h ago") ·
     status glyph · ⋯.
   - Same states as MediaCard: hover wash, selected wash, the check and ⋯
     on hover, focus or touch, long press to select on touch.
   - One tab stop; arrows, J/K and X as in MediaGrid (media-keys.ts). */

export type MediaColumn =
	| "length"
	| "size"
	| "format"
	| "uploaded"
	| "uploader"
	| "version"
	| "status"
	| "age";
export type MediaTableSort = "newest" | "oldest" | "name" | "length" | "size";

type ColumnSpec = {
	label: string;
	width: number;
	align?: "end";
	/* Hidden below this breakpoint. Status shows everywhere (as a glyph on phones). */
	from: "md" | "lg";
	sort?: (current: MediaTableSort | undefined) => MediaTableSort;
};

const COLUMNS: Record<MediaColumn, ColumnSpec> = {
	length: { label: "Length", width: 72, align: "end", from: "md", sort: () => "length" },
	size: { label: "Size", width: 80, align: "end", from: "md", sort: () => "size" },
	format: { label: "Format", width: 120, from: "lg" },
	uploaded: {
		label: "Uploaded",
		width: 112,
		from: "md",
		sort: (current) => (current === "newest" ? "oldest" : "newest"),
	},
	uploader: { label: "Uploaded by", width: 120, from: "lg" },
	version: { label: "Version", width: 72, from: "md" },
	status: { label: "Status", width: 112, from: "md" },
	age: { label: "Age", width: 96, align: "end", from: "md" },
};

const SORTED_BY: Partial<Record<MediaTableSort, MediaColumn | "name">> = {
	name: "name",
	length: "length",
	size: "size",
	newest: "uploaded",
	oldest: "uploaded",
};

const HIDE = { md: "max-md:hidden", lg: "max-lg:hidden" } as const;

export type MediaTableFolder = {
	id: string;
	name: string;
	parentId: string | null;
	href: string;
	counts?: FolderCounts;
	menu?: ReactNode;
};

export type MediaTableProps = MediaKeyHandlers & {
	label: string;
	columns: readonly MediaColumn[];
	folders?: readonly MediaTableFolder[];
	videos: readonly Video[];
	hrefFor: (video: Video) => string;
	/* The Name column's second line; defaults to the uploader (and the
	   format for raw clips). */
	secondLine?: (video: Video) => ReactNode;
	menuFor?: (video: Video) => ReactNode;
	dragFor?: (video: Video) => { payload: MovePayload; count: number; fromFolderId?: string | null } | null;
	/* Selection: a select column, a header check, and row checks. */
	selectable?: boolean;
	selectedIds?: ReadonlySet<string>;
	onSelect?: (id: string, range: boolean) => void;
	onSelectAll?: () => void;
	sort?: MediaTableSort;
	onSortChange?: (next: MediaTableSort) => void;
	className?: string;
};

/* The template for each breakpoint, published as custom properties so
   the header and every row share one set of tracks. */
function templates(columns: readonly MediaColumn[], selectable: boolean, selecting: boolean, menu: boolean) {
	const tail = menu ? ["28px"] : [];
	/* Phones have no hover to reveal a checkbox: the column appears only
	   once a long-press has started a selection. */
	const at = (from: "phone" | "md" | "lg") =>
		[
			selectable && (from !== "phone" || selecting) ? "24px" : null,
			"56px",
			"minmax(0,1fr)",
			...columns
				.filter((column) => {
					if (from === "phone") return false;
					return from === "lg" || COLUMNS[column].from === "md";
				})
				.map((column) => `${COLUMNS[column].width}px`),
			from === "phone" && columns.includes("status") ? "auto" : null,
			...tail,
		]
			.filter(Boolean)
			.join(" ");
	return {
		"--cols-phone": at("phone"),
		"--cols-md": at("md"),
		"--cols-lg": at("lg"),
	} as CSSProperties;
}

const ROW_GRID =
	"grid grid-cols-(--cols-phone) items-center gap-x-3 px-3 md:grid-cols-(--cols-md) lg:grid-cols-(--cols-lg) max-md:px-0";

export function MediaTable({
	label,
	columns,
	folders = [],
	videos,
	hrefFor,
	secondLine,
	menuFor,
	dragFor,
	selectable = false,
	selectedIds,
	onSelect,
	onSelectAll,
	sort,
	onSortChange,
	onToggle,
	onExtend,
	className,
}: MediaTableProps) {
	const ref = useRef<HTMLDivElement>(null);
	const keys = useMediaKeys(ref, {
		onToggle: onToggle ?? (selectable && onSelect ? (id) => onSelect(id, false) : undefined),
		onExtend,
	});
	const hasMenu = Boolean(menuFor) || folders.some((folder) => folder.menu);
	const selecting = (selectedIds?.size ?? 0) > 0;
	const style = templates(columns, selectable, selecting, hasMenu);
	const selectedCount = videos.filter((video) => selectedIds?.has(video.id)).length;
	const all = videos.length > 0 && selectedCount === videos.length;
	const sortedBy = sort ? SORTED_BY[sort] : undefined;

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: the arrow keys move focus between the rows' links; the links are the controls
		<div
			ref={ref}
			data-media-list
			style={style}
			onKeyDown={keys.onKeyDown}
			onFocus={keys.onFocus}
			className={cn("flex flex-col", className)}
		>
			<div className={cn(ROW_GRID, "h-8 text-mini text-muted-foreground max-md:hidden")}>
				{selectable ? (
					<span className="flex">
						<Checkbox
							checked={all}
							indeterminate={selectedCount > 0 && !all}
							aria-label={all ? "Deselect all" : "Select all"}
							onCheckedChange={() => onSelectAll?.()}
						/>
					</span>
				) : null}
				<span />
				<HeaderCell
					label="Name"
					active={sortedBy === "name"}
					direction="up"
					onSort={onSortChange ? () => onSortChange("name") : undefined}
				/>
				{columns.map((column) => {
					const spec = COLUMNS[column];
					const next = spec.sort;
					return (
						<HeaderCell
							key={column}
							label={spec.label}
							align={spec.align}
							className={spec.from === "lg" ? HIDE.lg : undefined}
							active={sortedBy === column}
							direction={sort === "oldest" ? "up" : "down"}
							onSort={next && onSortChange ? () => onSortChange(next(sort)) : undefined}
						/>
					);
				})}
				{hasMenu ? <span /> : null}
			</div>
			<ul aria-label={label} className="flex flex-col">
				{folders.map((folder) => (
					<FolderRow
						key={folder.id}
						folder={folder}
						columns={columns}
						selectable={selectable}
						selecting={selecting}
						hasMenu={hasMenu}
					/>
				))}
				{videos.map((video) => (
					<VideoRow
						key={video.id}
						video={video}
						href={hrefFor(video)}
						columns={columns}
						secondLine={secondLine}
						menu={menuFor?.(video)}
						drag={dragFor?.(video) ?? null}
						hasMenu={hasMenu}
						selectable={selectable}
						selected={selectedIds?.has(video.id) ?? false}
						selecting={selecting}
						onSelect={onSelect}
					/>
				))}
			</ul>
		</div>
	);
}

function HeaderCell({
	label,
	align,
	active,
	direction,
	onSort,
	className,
}: {
	label: string;
	align?: "end";
	active: boolean;
	direction: "up" | "down";
	onSort?: () => void;
	className?: string;
}) {
	const Arrow = direction === "up" ? ArrowUpIcon : ArrowDownIcon;
	return (
		<span className={cn("flex min-w-0", align === "end" && "justify-end", className)}>
			{onSort ? (
				<Button
					variant="text"
					size="inline"
					aria-pressed={active}
					aria-label={`Sort by ${label}${active ? (direction === "up" ? ", ascending" : ", descending") : ""}`}
					onClick={onSort}
					className={cn(
						"gap-1 font-normal text-muted-foreground hover:text-foreground",
						active && "text-foreground",
					)}
				>
					{label}
					{active ? <Arrow aria-hidden className="size-3" /> : null}
				</Button>
			) : (
				<span className="truncate">{label}</span>
			)}
		</span>
	);
}

/* The row's selection wash, hover wash and focus ring. */
const ROW_SURFACE =
	"group/row relative h-11 rounded-md transition-colors duration-(--duration-fast) ease-out hover:bg-state-hover has-[[data-media-focus]:focus-visible]:outline-2 has-[[data-media-focus]:focus-visible]:-outline-offset-2 has-[[data-media-focus]:focus-visible]:outline-focus-ring max-md:h-13";

const NAME_LINK =
	"block min-w-0 truncate text-regular font-medium text-foreground outline-none after:absolute after:inset-0 after:rounded-md";

function FolderRow({
	folder,
	columns,
	selectable,
	selecting,
	hasMenu,
}: {
	folder: MediaTableFolder;
	columns: readonly MediaColumn[];
	selectable: boolean;
	selecting: boolean;
	hasMenu: boolean;
}) {
	return (
		<li
			data-media-item
			data-media-id={folder.id}
			data-drop-folder={folder.id}
			data-drop-folder-name={folder.name}
			draggable
			onDragStart={(event) =>
				startMoveDrag(event, { kind: "folder", folderId: folder.id }, folder.name, {
					fromFolderId: folder.parentId,
				})
			}
			className={cn(ROW_GRID, ROW_SURFACE)}
		>
			{selectable ? <span className={cn(!selecting && "max-md:hidden")} /> : null}
			<span className="grid h-8 w-14 place-items-center rounded-sm bg-muted/40">
				<FolderIcon aria-hidden className="size-4 text-muted-foreground" />
			</span>
			<span className="flex min-w-0 flex-col">
				<Link to={folder.href} data-media-focus draggable={false} title={folder.name} className={NAME_LINK}>
					{folder.name}
				</Link>
				<span className="truncate text-mini text-muted-foreground">{folderCountsLabel(folder.counts)}</span>
			</span>
			{columns.map((column) => (
				<span key={column} className={cn("max-md:hidden", COLUMNS[column].from === "lg" && HIDE.lg)} />
			))}
			{columns.includes("status") ? <span className="md:hidden" /> : null}
			{hasMenu ? <RowMenu label={folder.name}>{folder.menu}</RowMenu> : null}
		</li>
	);
}

function VideoRow({
	video,
	href,
	columns,
	secondLine,
	menu,
	drag,
	hasMenu,
	selectable,
	selected,
	selecting,
	onSelect,
}: {
	video: Video;
	href: string;
	columns: readonly MediaColumn[];
	secondLine?: (video: Video) => ReactNode;
	menu: ReactNode;
	drag: { payload: MovePayload; count: number; fromFolderId?: string | null } | null;
	hasMenu: boolean;
	selectable: boolean;
	selected: boolean;
	selecting: boolean;
	onSelect?: (id: string, range: boolean) => void;
}) {
	const state = useMediaState(video);
	const thumbRef = useRef<HTMLSpanElement>(null);
	const name = video.kind === "raw" ? videoFileName(video) : video.title;
	const size = video.source.sizeBytes ?? video.proxy.sizeBytes;
	const duration = formatDuration(video.durationSeconds);
	const press = useLongPress(selectable && onSelect ? () => onSelect(video.id, false) : undefined, selecting);
	const second =
		secondLine?.(video) ??
		([video.kind === "raw" ? formatVideoFormat(video) : null, video.uploadedBy.name || video.uploadedBy.email]
			.filter(Boolean)
			.join(" · ") ||
			null);
	const phoneLine = [duration, size !== null ? formatBytes(size) : null, formatShortDate(video.createdAt)]
		.filter(Boolean)
		.join(" · ");

	const cell = (column: MediaColumn): ReactNode => {
		switch (column) {
			case "length":
				return duration ?? "—";
			case "size":
				return size !== null ? formatBytes(size) : "—";
			case "format":
				return <span className="truncate">{formatVideoFormat(video) ?? "—"}</span>;
			case "uploaded":
			case "age":
				return (
					<time
						className="relative truncate"
						dateTime={new Date(video.createdAt).toISOString()}
						title={formatFullDate(video.createdAt)}
					>
						{formatShortDate(video.createdAt)}
					</time>
				);
			case "uploader":
				return <span className="truncate">{video.uploadedBy.name || video.uploadedBy.email}</span>;
			case "version":
				return video.kind === "raw" ? "Raw" : <span className="truncate">{versionLabel(video)}</span>;
			case "status":
				return <MediaStatusLabel state={state} showReady />;
		}
	};

	return (
		<li
			data-media-item
			data-media-id={video.id}
			data-selected={selected || undefined}
			draggable={drag ? true : undefined}
			onDragStart={
				drag
					? (event) =>
							startMoveDrag(event, drag.payload, name, {
								fromFolderId: drag.fromFolderId,
								image: { from: thumbRef.current, count: drag.count },
							})
					: undefined
			}
			className={cn(ROW_GRID, ROW_SURFACE, selected && "bg-state-selected hover:bg-state-selected")}
		>
			{selectable ? (
				<span
					className={cn(
						"relative z-10 flex transition-opacity duration-(--duration-fast) ease-out",
						selected || selecting
							? "opacity-100"
							: "opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 pointer-coarse:opacity-100 max-md:hidden",
					)}
				>
					<Checkbox
						checked={selected}
						tabIndex={-1}
						aria-label={`Select ${name}`}
						onCheckedChange={(_checked, details) =>
							onSelect?.(
								video.id,
								Boolean(details.event && "shiftKey" in details.event && details.event.shiftKey),
							)
						}
					/>
				</span>
			) : null}
			<span
				ref={thumbRef}
				className="relative block h-8 w-14 overflow-clip rounded-sm outline-1 -outline-offset-1 outline-(--media-outline)"
			>
				<MediaThumbnail video={video} className="[&_svg]:size-4" />
			</span>
			<span className="flex min-w-0 flex-col">
				<Link
					to={href}
					data-media-focus
					draggable={false}
					title={name}
					onClick={(event) => {
						if (!selectable || !onSelect) return;
						if (event.metaKey || event.ctrlKey || event.shiftKey) {
							event.preventDefault();
							onSelect(video.id, event.shiftKey);
						} else if (press.consumeClick()) {
							event.preventDefault();
						}
					}}
					{...press.handlers}
					className={NAME_LINK}
				>
					{name}
				</Link>
				{second ? (
					<span className="truncate text-mini text-muted-foreground max-md:hidden">{second}</span>
				) : null}
				{phoneLine ? (
					<span className="truncate text-mini text-muted-foreground tabular-nums md:hidden">{phoneLine}</span>
				) : null}
			</span>
			{columns.map((column) => {
				const spec = COLUMNS[column];
				return (
					<span
						key={column}
						className={cn(
							"flex min-w-0 text-regular text-muted-foreground tabular-nums max-md:hidden",
							spec.align === "end" && "justify-end",
							spec.from === "lg" && HIDE.lg,
						)}
					>
						{cell(column)}
					</span>
				);
			})}
			{columns.includes("status") ? (
				<span className="flex md:hidden" title={mediaStateLabel(state)}>
					{state.kind === "ready" ? null : <MediaStatusGlyph state={state} />}
					<span className="sr-only">{mediaStateLabel(state)}</span>
				</span>
			) : null}
			{hasMenu ? <RowMenu label={name}>{menu}</RowMenu> : null}
		</li>
	);
}

function RowMenu({ label, children }: { label: string; children: ReactNode }) {
	return (
		<span className="relative z-10 flex justify-end">
			{children ? (
				<DropdownMenu>
					<DropdownMenuTrigger
						render={
							<Button
								variant="ghost"
								size="icon-xs"
								data-media-secondary
								aria-label={`More for ${label}`}
								className="opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 data-popup-open:opacity-100 pointer-coarse:opacity-100 max-md:size-10"
							/>
						}
					>
						<DotsThreeIcon weight="bold" />
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end" className="min-w-52">
						{children}
					</DropdownMenuContent>
				</DropdownMenu>
			) : null}
		</span>
	);
}

/* Loading rows in the table's geometry. */
export function MediaTableSkeleton({ rows = 8 }: { rows?: number }) {
	return (
		<div aria-hidden className="flex flex-col">
			{Array.from({ length: rows }, (_, index) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: static placeholders
				<div key={index} className="flex h-11 items-center gap-3 px-3 max-md:h-13 max-md:px-0">
					<Skeleton className="h-8 w-14 rounded-sm" />
					<div className="flex min-w-0 flex-1 flex-col gap-1.5">
						<Skeleton className="h-3 w-2/5 rounded-sm" />
						<Skeleton className="h-2.5 w-1/4 rounded-sm" />
					</div>
				</div>
			))}
		</div>
	);
}
