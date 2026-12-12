import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { startMoveDrag } from "#/components/folders/dnd.ts";
import { pluralize } from "#/components/folders/format.ts";
import { CaretRightIcon, DotsThreeIcon, FolderIcon } from "#/components/icons/icons.tsx";
import { Button } from "#/components/ui/button.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "#/components/ui/dropdown-menu.tsx";
import { cn } from "#/lib/utils.ts";
import type { Folder } from "#shared/contract.ts";

/* A subfolder in a MediaGrid:
   one row tall in the cards' columns, so folders and videos share one
   grid without section headings. h-14 on bg-muted/40: the folder glyph,
   the name, its counts, and ⋯ on hover. On phones it becomes a full-width
   44px row with a chevron.

   - It's a drop target for files and for moved items: the page's drop
     handler (drop-overlay.tsx) finds it by data-drop-folder and marks it
     data-drop-over, which media.css paints (selected wash + 2px ring).
   - Draggable onto other folders when `draggable`. */

export type FolderCounts = { folders: number; videos: number };

/* "3 folders · 27 videos", "12 videos", "Empty". */
export function folderCountsLabel(counts: FolderCounts | undefined) {
	if (!counts) return null;
	const parts = [
		counts.folders > 0 ? pluralize(counts.folders, "folder") : null,
		counts.videos > 0 ? pluralize(counts.videos, "video") : null,
	].filter(Boolean);
	return parts.length > 0 ? parts.join(" · ") : "Empty";
}

export function FolderTile({
	folder,
	href,
	counts,
	menu,
	selected = false,
	draggable = false,
	className,
}: {
	folder: Pick<Folder, "id" | "name" | "parentId">;
	href: string;
	counts?: FolderCounts;
	/* The ⋯ menu's rows. */
	menu?: ReactNode;
	selected?: boolean;
	draggable?: boolean;
	className?: string;
}) {
	const label = folderCountsLabel(counts);
	return (
		<li
			data-media-item
			data-media-id={folder.id}
			data-drop-folder={folder.id}
			data-drop-folder-name={folder.name}
			draggable={draggable || undefined}
			onDragStart={
				draggable
					? (event) =>
							startMoveDrag(event, { kind: "folder", folderId: folder.id }, folder.name, {
								fromFolderId: folder.parentId,
							})
					: undefined
			}
			className={cn(
				"group/folder relative flex h-14 min-w-0 items-center gap-3 rounded-lg bg-muted/40 pr-2 pl-3 transition-colors duration-(--duration-fast) ease-out",
				"hover:bg-state-hover has-[[data-media-focus]:focus-visible]:outline-2 has-[[data-media-focus]:focus-visible]:outline-focus-ring",
				"max-md:h-11 max-md:bg-transparent max-md:px-0",
				selected && "bg-state-selected hover:bg-state-selected",
				className,
			)}
		>
			<FolderIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
			<Link
				to={href}
				data-media-focus
				draggable={false}
				title={folder.name}
				className="min-w-0 grow truncate text-regular font-medium text-foreground outline-none after:absolute after:inset-0 after:rounded-lg"
			>
				{folder.name}
			</Link>
			{label ? (
				<span className="min-w-0 shrink-[4] truncate text-mini text-muted-foreground tabular-nums">
					{label}
				</span>
			) : null}
			{menu ? (
				<div className="relative z-10 shrink-0">
					<DropdownMenu>
						<DropdownMenuTrigger
							render={
								<Button
									variant="ghost"
									size="icon-xs"
									data-media-secondary
									aria-label={`More for ${folder.name}`}
									className="opacity-0 group-hover/folder:opacity-100 group-focus-within/folder:opacity-100 data-popup-open:opacity-100 pointer-coarse:opacity-100 max-md:hidden"
								/>
							}
						>
							<DotsThreeIcon weight="bold" />
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end" className="min-w-48">
							{menu}
						</DropdownMenuContent>
					</DropdownMenu>
				</div>
			) : null}
			<CaretRightIcon aria-hidden className="size-3.5 shrink-0 text-faint-foreground md:hidden" />
		</li>
	);
}
