import type { Dispatch, SetStateAction } from "react";
import { toast } from "sonner";
import {
	ChatCircleTextIcon,
	ColumnsIcon,
	LinkIcon,
	PictureInPictureIcon,
	ShieldCheckIcon,
	SidebarSimpleIcon,
	TrashIcon,
} from "#/components/icons/icons.tsx";
import type { PlayerCommands, PlayerStore, TimeSpan } from "#/components/molecules/player/player-store.ts";
import { transportShortcuts } from "#/components/molecules/player/transport-shortcuts.ts";
import type { CommentActions } from "#/components/molecules/review/comment-row.tsx";
import { useRegisterCommands } from "#/lib/commands.ts";
import type { VideoPageData } from "#/lib/queries/video.ts";
import { type Shortcut, useShortcuts } from "#/lib/shortcuts.ts";
import type { AnnotationDrafts } from "./annotation-drafts.tsx";
import { threadAt } from "./review-following.tsx";
import type { CommentPermissions, CommentThread } from "./threads.ts";
import { deleteLabel } from "./video-dialogs.tsx";

/* The review page's keys and its "On this video" commands
   (video-page.tsx): the player's transport, comments, spans and the page.
   The transport keys come from transportShortcuts; captions and full
   screen are this page's own. */
export function useReviewShortcuts({
	data,
	store,
	commands,
	seek,
	fullscreen,
	duration,
	frame,
	ready,
	playerReady,
	drawing,
	canAnnotate,
	canEdit,
	canCompare,
	canDelete,
	isCut,
	isPhone,
	panelOpen,
	selection,
	setSelection,
	clickedId,
	setClickedId,
	timeOrdered,
	threads,
	permissions,
	actions,
	annotate,
	openComposer,
	saveSelect,
	setSwitcherOpen,
	openCompare,
	toggleSidePanel,
	copyLink,
	openQc,
	setDialog,
}: {
	data: VideoPageData;
	store: PlayerStore;
	commands: PlayerCommands;
	seek: (seconds: number) => void;
	fullscreen: { toggle: () => void };
	duration: number;
	frame: number;
	ready: boolean;
	playerReady: boolean;
	drawing: boolean;
	canAnnotate: boolean;
	canEdit: boolean;
	canCompare: boolean;
	canDelete: boolean;
	isCut: boolean;
	isPhone: boolean;
	panelOpen: boolean;
	selection: TimeSpan | null;
	setSelection: Dispatch<SetStateAction<TimeSpan | null>>;
	clickedId: string | null;
	setClickedId: (id: string | null) => void;
	timeOrdered: readonly CommentThread[];
	threads: readonly CommentThread[];
	permissions: CommentPermissions;
	actions: CommentActions;
	annotate: AnnotationDrafts;
	openComposer: (seconds: number) => void;
	saveSelect: () => void;
	setSwitcherOpen: (open: boolean) => void;
	openCompare: () => void;
	toggleSidePanel: () => void;
	copyLink: () => void;
	openQc: () => void;
	setDialog: (dialog: "delete") => void;
}) {
	/* Marks an in or out point at the playhead (I / O). */
	const mark = (point: "in" | "out") => {
		const at = store.get().currentTime;
		if (point === "in") {
			setSelection((current) => [at, current && current[1] > at ? current[1] : at]);
			return;
		}
		if (!selection) {
			toast.info("Press I at the start of the span first");
			return;
		}
		const start = Math.min(selection[0], at);
		setSelection([start, Math.max(selection[0], at)]);
	};

	const stepThread = (direction: 1 | -1) => {
		if (timeOrdered.length === 0) return;
		const at = store.get().currentTime;
		const target =
			direction === 1
				? timeOrdered.find(({ comment }) => comment.timestampSeconds > at + frame / 2)
				: [...timeOrdered].reverse().find(({ comment }) => comment.timestampSeconds < at - frame / 2);
		if (!target) return;
		commands.pause();
		seek(target.comment.timestampSeconds);
		setClickedId(target.comment.id);
	};

	/* The selected thread, read when a key needs it (the list and the
	   timeline follow the playhead in their own leaves). */
	const selectedThreadNow = () => {
		const id = clickedId ?? threadAt(timeOrdered, store.get().currentTime, frame);
		return id ? threads.find((thread) => thread.comment.id === id) : undefined;
	};

	const live = ready && playerReady && !drawing;
	const transport = transportShortcuts({ prefix: "player", commands, end: duration, enabled: live });
	const shortcuts: Shortcut[] = [
		transport.toggle,
		transport.back,
		transport.forward,
		transport.prevFrame,
		transport.nextFrame,
		transport.backSecond,
		transport.forwardSecond,
		transport.start,
		transport.end,
		transport.slower,
		transport.faster,
		transport.mute,
		{
			id: "player.captions",
			label: "Captions",
			keys: "S",
			group: "Player",
			enabled: live && store.get().captions !== "none",
			run: commands.toggleCaptions,
		},
		{
			id: "player.fullscreen",
			label: "Full screen",
			keys: "F",
			group: "Player",
			enabled: !drawing && ready,
			run: fullscreen.toggle,
		},
		{
			id: "comments.comment",
			label: "Comment at this frame",
			keys: "C",
			group: "Comments",
			enabled: ready && !drawing,
			run: () => {
				commands.pause();
				openComposer(selection ? selection[0] : store.get().currentTime);
			},
		},
		{
			id: "comments.draw",
			label: "Draw on the frame",
			keys: "D",
			group: "Comments",
			enabled: canAnnotate && !drawing,
			run: () => annotate.start("new", selection ? selection[0] : store.get().currentTime),
		},
		{
			id: "comments.in",
			label: "Mark the start of a span",
			keys: ["I", "Shift+I"],
			group: "Comments",
			enabled: live,
			run: () => mark("in"),
		},
		{
			id: "comments.out",
			label: "Mark the end of a span",
			keys: ["O", "Shift+O"],
			group: "Comments",
			enabled: live,
			run: () => mark("out"),
		},
		{
			id: "comments.save-select",
			label: "Save the range as a select",
			keys: "Shift+S",
			group: "Comments",
			enabled: canEdit && !drawing && selection !== null && selection[1] > selection[0],
			run: () => saveSelect(),
		},
		{
			id: "comments.clear",
			label: "Clear the span",
			keys: "Escape",
			group: "Comments",
			enabled: !drawing && (selection !== null || clickedId !== null),
			run: () => {
				if (selection) setSelection(null);
				else setClickedId(null);
			},
		},
		{
			id: "comments.next",
			label: "Next comment",
			keys: "N",
			group: "Comments",
			enabled: live,
			run: () => stepThread(1),
		},
		{
			id: "comments.previous",
			label: "Previous comment",
			keys: "Shift+N",
			group: "Comments",
			enabled: live,
			run: () => stepThread(-1),
		},
		{
			id: "comments.resolve",
			label: "Resolve the selected comment",
			keys: "R",
			group: "Comments",
			enabled: !drawing && permissions.canResolve && threads.length > 0,
			run: () => {
				const thread = selectedThreadNow();
				if (thread) actions.setResolved(thread.comment, !thread.comment.resolved);
			},
		},
		{
			id: "page.versions",
			label: "Versions",
			keys: "V",
			group: "Page",
			enabled: isCut && !drawing,
			run: () => setSwitcherOpen(true),
		},
		{
			id: "page.compare",
			label: "Compare versions",
			keys: "Shift+C",
			group: "Page",
			enabled: canCompare && !drawing,
			run: openCompare,
		},
		{
			id: "page.side-panel",
			label: "Hide or show the side panel",
			keys: "]",
			group: "Page",
			enabled: !isPhone && !drawing,
			run: toggleSidePanel,
		},
	];
	useShortcuts(shortcuts);

	useRegisterCommands("On this video", [
		{
			id: "video.comment",
			label: "Comment at this frame",
			icon: <ChatCircleTextIcon />,
			shortcut: "C",
			disabled: !ready,
			run: () => {
				commands.pause();
				openComposer(store.get().currentTime);
			},
		},
		{
			id: "video.compare",
			label: "Compare versions",
			icon: <ColumnsIcon />,
			shortcut: "Shift+C",
			disabled: !canCompare,
			run: openCompare,
		},
		{ id: "video.copy-link", label: "Copy link", icon: <LinkIcon />, run: () => copyLink() },
		{
			id: "video.pip",
			label: "Picture in picture",
			icon: <PictureInPictureIcon />,
			disabled: !ready,
			run: commands.pictureInPicture,
		},
		{
			id: "video.panel",
			label: panelOpen ? "Hide the side panel" : "Show the side panel",
			icon: <SidebarSimpleIcon />,
			shortcut: "]",
			disabled: isPhone,
			run: toggleSidePanel,
		},
		{
			id: "video.qc",
			label: "Show quality checks",
			icon: <ShieldCheckIcon />,
			disabled: !ready,
			run: openQc,
		},
		{
			id: "video.delete",
			label: deleteLabel(data),
			icon: <TrashIcon />,
			disabled: !canDelete,
			run: () => setDialog("delete"),
		},
	]);
}
