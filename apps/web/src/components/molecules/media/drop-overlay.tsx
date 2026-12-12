import { useEffect, useRef, useState } from "react";
import {
	activeMoveDrag,
	dragHasFiles,
	isMoveDrag,
	type MovePayload,
	readMoveDrag,
} from "#/components/folders/dnd.ts";
import { UploadIcon } from "#/components/icons/icons.tsx";
import { projectIdFromPath } from "#/components/shell/paths.ts";
import "./media.css";

/* Drag and drop for a page that holds media. Files dropped anywhere upload to the page's folder;
   dropped on a folder (a FolderTile or table row marked data-drop-folder,
   a sidebar folder, a header crumb: any link to a folder page) they upload
   there instead. Cards and tiles dragged onto a folder move into it.

   usePageDrop listens on the window, so the targets need no handlers of
   their own: it marks the folder under the pointer data-drop-over
   (media.css paints it) and reports it, and the page shows DropOverlay
   while files are over it. Invalid move targets (the item's own folder,
   the folder itself) show nothing and refuse the drop. The sidebar's tree
   handles moves onto its rows itself; files are this hook's. */

export type DropFolder = { id: string; name: string };

type Hit = DropFolder & { element: Element };

function folderAt(target: EventTarget | null): Hit | null {
	if (!(target instanceof Element)) return null;
	const tile = target.closest<HTMLElement>("[data-drop-folder]");
	if (tile?.dataset.dropFolder) {
		return { id: tile.dataset.dropFolder, name: tile.dataset.dropFolderName ?? "", element: tile };
	}
	const link = target.closest<HTMLAnchorElement>("a[href]");
	if (link) {
		const id = projectIdFromPath(new URL(link.href, window.location.href).pathname);
		if (id) return { id, name: link.title || link.textContent?.trim() || "", element: link };
	}
	return null;
}

function canMove(payload: MovePayload, fromFolderId: string | null, targetId: string) {
	if (targetId === fromFolderId) return false;
	return payload.kind === "videos" || payload.folderId !== targetId;
}

const IN_SIDEBAR = "[aria-label='Sidebar'],[aria-label='Navigation']";
/* No dragover for this long means the drag left the window or ended. */
const IDLE_MS = 200;

export function usePageDrop({
	enabled,
	folder,
	onFiles,
	onMove,
}: {
	enabled: boolean;
	/* Where files land when they aren't over another folder. */
	folder: DropFolder | null;
	onFiles: (files: File[], target: DropFolder) => void;
	onMove: (payload: MovePayload, target: DropFolder) => void;
}) {
	const [files, setFiles] = useState<DropFolder | null>(null);
	const latest = useRef({ folder, onFiles, onMove });
	latest.current = { folder, onFiles, onMove };

	useEffect(() => {
		if (!enabled) {
			setFiles(null);
			return;
		}
		let marked: Element | null = null;
		let idle: number | undefined;
		const mark = (element: Element | null) => {
			if (marked === element) return;
			marked?.removeAttribute("data-drop-over");
			element?.setAttribute("data-drop-over", "");
			marked = element;
		};
		const reset = () => {
			window.clearTimeout(idle);
			mark(null);
			setFiles(null);
		};

		/* The folder this event would drop into, or null to refuse it. */
		const resolve = (event: DragEvent): { hit: Hit | null; target: DropFolder } | null => {
			const hit = folderAt(event.target);
			if (dragHasFiles(event)) {
				const target = hit ?? latest.current.folder;
				return target ? { hit, target } : null;
			}
			if (!isMoveDrag(event) || !hit) return null;
			if (event.target instanceof Element && event.target.closest(IN_SIDEBAR)) return null;
			const move = activeMoveDrag();
			if (move && !canMove(move.payload, move.fromFolderId, hit.id)) return null;
			return { hit, target: hit };
		};

		const over = (event: DragEvent) => {
			if (event.defaultPrevented) return;
			const found = resolve(event);
			const isFiles = dragHasFiles(event);
			window.clearTimeout(idle);
			idle = window.setTimeout(reset, IDLE_MS);
			if (!found) {
				mark(null);
				if (isFiles) setFiles(null);
				return;
			}
			event.preventDefault();
			if (event.dataTransfer) event.dataTransfer.dropEffect = isFiles ? "copy" : "move";
			mark(found.hit?.element ?? null);
			if (isFiles) {
				setFiles((current) =>
					current?.id === found.target.id && current.name === found.target.name ? current : found.target,
				);
			}
		};

		const drop = (event: DragEvent) => {
			if (event.defaultPrevented) {
				reset();
				return;
			}
			const found = resolve(event);
			reset();
			if (!found) return;
			event.preventDefault();
			if (dragHasFiles(event)) {
				const dropped = Array.from(event.dataTransfer?.files ?? []);
				if (dropped.length > 0) latest.current.onFiles(dropped, found.target);
				return;
			}
			const payload = readMoveDrag(event);
			if (payload) latest.current.onMove(payload, found.target);
		};

		window.addEventListener("dragenter", over);
		window.addEventListener("dragover", over);
		window.addEventListener("drop", drop);
		window.addEventListener("dragend", reset);
		return () => {
			window.removeEventListener("dragenter", over);
			window.removeEventListener("dragover", over);
			window.removeEventListener("drop", drop);
			window.removeEventListener("dragend", reset);
			reset();
		};
	}, [enabled]);

	return { files };
}

/* Covers the panel while files are dragged over the page: an info wash
   with a 2px info ring, 8px in from the panel's edge, and one centred line
   naming where they'll land. Fades in over 150ms, no scale; pointer events
   pass through to the targets under it. Render it anywhere inside the
   shell's panel ([data-page-frame], which positions it). */
export function DropOverlay({ target }: { target: DropFolder | null }) {
	if (!target) return null;
	return (
		<div
			aria-hidden
			data-drop-overlay
			className="pointer-events-none absolute inset-2 z-40 grid place-items-center rounded-xl bg-info/8 inset-ring-2 inset-ring-info transition-opacity duration-(--duration-fast) ease-out starting:opacity-0"
		>
			<p className="flex max-w-[80%] items-center gap-2 rounded-lg bg-popover px-3 py-2 text-regular font-medium text-foreground shadow-(--elevation-2)">
				<UploadIcon className="size-4 shrink-0 text-info" />
				<span className="truncate">Drop to upload to {target.name}</span>
			</p>
		</div>
	);
}
