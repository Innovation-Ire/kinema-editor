// Moving videos and folders by dragging them onto a folder (a tile, a
// sidebar row or a header crumb). Uses native drag and drop with a private
// MIME type, so the page's file-drop handler (which only reacts to "Files")
// never mistakes a move for an upload.
import type { DragEvent } from "react";
import { photoType } from "#shared/photos.ts";

const MOVE_MIME = "application/x-kinema-move";

export type MovePayload = { kind: "videos"; videoIds: string[] } | { kind: "folder"; folderId: string };

/* dataTransfer can't be read during dragover, so the payload of a drag
   started on this page is kept here until it ends: drop targets use it to
   show nothing where the drop would be invalid. */
let activeMove: { payload: MovePayload; fromFolderId: string | null } | null = null;

export function activeMoveDrag() {
	return activeMove;
}

export function startMoveDrag(
	event: DragEvent,
	payload: MovePayload,
	label: string,
	options: { fromFolderId?: string | null; image?: { from: Element | null; count: number } } = {},
) {
	event.dataTransfer.effectAllowed = "move";
	event.dataTransfer.setData(MOVE_MIME, JSON.stringify(payload));
	event.dataTransfer.setData("text/plain", label);
	activeMove = { payload, fromFolderId: options.fromFolderId ?? null };
	const clear = () => {
		activeMove = null;
		window.removeEventListener("dragend", clear, true);
	};
	window.addEventListener("dragend", clear, true);
	if (options.image) setDragImage(event, options.image.from, options.image.count);
}

/* The drag image: the first thumbnail at 160×90 with a count badge when
   more than one item moves. Built above the viewport, handed to the
   browser (which snapshots it at once) and removed on the next frame. */
function setDragImage(event: DragEvent, from: Element | null, count: number) {
	const image = from?.querySelector("img");
	if (!image && count <= 1) return;
	const ghost = document.createElement("div");
	ghost.className =
		"pointer-events-none fixed top-0 left-0 h-[90px] w-[160px] -translate-y-full overflow-clip rounded-lg bg-muted";
	if (image) {
		const copy = image.cloneNode() as HTMLImageElement;
		copy.className = "size-full object-cover";
		ghost.append(copy);
	}
	if (count > 1) {
		const badge = document.createElement("span");
		badge.textContent = String(count);
		badge.className =
			"absolute top-1.5 right-1.5 grid h-5 min-w-5 place-items-center rounded-full bg-primary px-1.5 text-micro font-semibold text-primary-foreground tabular-nums";
		ghost.append(badge);
	}
	document.body.append(ghost);
	event.dataTransfer.setDragImage(ghost, 16, 16);
	requestAnimationFrame(() => ghost.remove());
}

export function isMoveDrag(event: { dataTransfer: DataTransfer | null }) {
	return Array.from(event.dataTransfer?.types ?? []).includes(MOVE_MIME);
}

export function readMoveDrag(event: { dataTransfer: DataTransfer | null }): MovePayload | null {
	try {
		const parsed = JSON.parse(event.dataTransfer?.getData(MOVE_MIME) ?? "") as MovePayload;
		if (parsed.kind === "videos" && Array.isArray(parsed.videoIds)) return parsed;
		if (parsed.kind === "folder" && typeof parsed.folderId === "string") return parsed;
	} catch {}
	return null;
}

export function dragHasFiles(event: { dataTransfer: DataTransfer | null }) {
	return Array.from(event.dataTransfer?.types ?? []).includes("Files");
}

const VIDEO_EXTENSIONS = /\.(mp4|mov|m4v|mxf|mkv|webm|avi|mts|m2ts)$/i;

export function isVideoFile(file: File) {
	return !!photoType(file) || file.type.startsWith("video/") || VIDEO_EXTENSIONS.test(file.name);
}
