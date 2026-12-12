import { type RefObject, useMemo } from "react";
import {
	ChatCircleTextIcon,
	ColumnsIcon,
	LinkIcon,
	PictureInPictureIcon,
	SidebarSimpleIcon,
	TrashIcon,
} from "#/components/icons/icons.tsx";
import { StatusPill } from "#/components/kit/status.tsx";
import type { MenuItem } from "#/components/molecules/menu-items.tsx";
import { PageHeader, type PageHeaderMenuItem } from "#/components/molecules/page-header.tsx";
import type { PlayerCommands, PlayerStore } from "#/components/molecules/player/player-store.ts";
import { VersionSwitcher } from "#/components/molecules/player/version-switcher.tsx";
import { QcBadge } from "#/components/molecules/qc/qc.tsx";
import type { CommentActions } from "#/components/molecules/review/comment-row.tsx";
import { ReviewStatusMenu } from "#/components/molecules/review/review-status-menu.tsx";
import { projectPath } from "#/components/shell/paths.ts";
import { Button } from "#/components/ui/button.tsx";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import type { VideoPageData } from "#/lib/queries/video.ts";
import type { WorkflowStatus } from "#shared/contract.ts";
import { DownloadMenu } from "./download-menu.tsx";
import type { qcBadgeState } from "./info-sections.tsx";
import type { NewLookMode } from "./new-look-dialog.tsx";
import type { ReviewDialog } from "./review-dialogs.tsx";
import { RoomPresence } from "./review-following.tsx";
import { deleteLabel } from "./video-dialogs.tsx";

/* The review page's header (video-page.tsx): crumbs, the title (renamed in
   place), the version switcher, the state pill, the QC chip, presence, the
   review status and the page's menu. The switcher, the review status, the
   QC chip and the header are memoised elements; their handlers reach them
   through a ref. Phones show the switcher, status, pill and chip in a
   context row under the player instead, so they're returned on their own
   too. */
export function useReviewHeader({
	data,
	teamSlug,
	store,
	commands,
	frameRate,
	withHours,
	selfId,
	isPhone,
	isWide,
	isCut,
	ready,
	canEdit,
	canCompare,
	canDelete,
	upgradePending,
	qcBadge,
	switcherOpen,
	setSwitcherOpen,
	panelOpen,
	sheetOpen,
	setSheetOpen,
	setNewLook,
	setDialog,
	goTo,
	openCompare,
	openQc,
	actions,
	handlers,
}: {
	data: VideoPageData;
	teamSlug: string;
	store: PlayerStore;
	commands: PlayerCommands;
	frameRate: number | null;
	withHours: boolean;
	selfId: string | undefined;
	isPhone: boolean;
	isWide: boolean;
	isCut: boolean;
	ready: boolean;
	canEdit: boolean;
	canCompare: boolean;
	canDelete: boolean;
	upgradePending: boolean;
	qcBadge: ReturnType<typeof qcBadgeState>;
	switcherOpen: boolean;
	setSwitcherOpen: (open: boolean) => void;
	panelOpen: boolean;
	sheetOpen: boolean;
	setSheetOpen: (update: (open: boolean) => boolean) => void;
	setNewLook: (mode: NewLookMode) => void;
	setDialog: (dialog: ReviewDialog) => void;
	goTo: (id: string) => void;
	openCompare: () => void;
	openQc: () => void;
	actions: CommentActions;
	handlers: RefObject<{
		copyLink: () => void;
		pickLook: () => void;
		setStatus: (workflowStatus: WorkflowStatus) => void;
		toggleSidePanel: () => void;
		rename: (next: string) => Promise<unknown>;
	}>;
}) {
	const { video, versions } = data;
	const videoId = video.id;

	const switcher = useMemo(
		() => (
			<VersionSwitcher
				video={video}
				versions={versions}
				open={switcherOpen}
				onOpenChange={setSwitcherOpen}
				onSwitch={goTo}
				className="text-small"
				variant="ghost"
				actions={{
					onUploadVersion: canEdit ? () => setNewLook("version") : undefined,
					onAddVariant: canEdit ? () => setNewLook("variant") : undefined,
					onPick: canEdit ? () => handlers.current.pickLook() : undefined,
					onRename: canEdit ? () => setDialog("rename-look") : undefined,
					onCompare: canCompare ? openCompare : undefined,
				}}
			/>
		),
		[
			video,
			versions,
			switcherOpen,
			goTo,
			canEdit,
			canCompare,
			openCompare,
			handlers,
			setSwitcherOpen,
			setNewLook,
			setDialog,
		],
	);
	const reviewStatus = useMemo(
		() =>
			isCut ? (
				<ReviewStatusMenu
					status={video.workflowStatus}
					disabled={!canEdit}
					onChange={(next) => handlers.current.setStatus(next)}
					className="text-small"
					variant="ghost"
				/>
			) : null,
		[isCut, video.workflowStatus, canEdit, handlers],
	);
	const statePill = upgradePending ? (
		<StatusPill tone="info" dot>
			Encoding 4K
		</StatusPill>
	) : video.status === "failed" ? (
		<StatusPill tone="error">Failed</StatusPill>
	) : video.status !== "ready" ? (
		<StatusPill tone="warn">{video.status === "uploading" ? "Uploading" : "Encoding"}</StatusPill>
	) : null;
	const qcChip = useMemo(
		() =>
			qcBadge ? (
				<KeyTooltip label="Quality checks">
					<Button
						variant="text"
						size={null}
						className="h-8 shrink-0 rounded-md px-1"
						aria-label={`Quality checks: ${qcBadge === "checking" ? "checking" : qcBadge.summary === "pass" ? "passed" : qcBadge.summary === "fail" ? "failed" : `${qcBadge.warnings} warnings`}. Show them`}
						onClick={openQc}
					>
						<QcBadge state={qcBadge} />
					</Button>
				</KeyTooltip>
			) : null,
		[qcBadge, openQc],
	);

	const header = useMemo(() => {
		const crumbs =
			data.folder.path.at(-1)?.id === data.folder.id
				? data.folder.path
				: [...data.folder.path, { id: data.folder.id, name: data.folder.name }];
		const menu: PageHeaderMenuItem[] = [
			{ label: "Copy link", icon: <LinkIcon />, onSelect: () => handlers.current.copyLink() },
			...(canCompare
				? [
						{
							label: "Compare…",
							icon: <ColumnsIcon />,
							shortcut: "Shift+C",
							onSelect: openCompare,
						} satisfies MenuItem,
					]
				: []),
			...(ready
				? [
						{
							label: "Picture in picture",
							icon: <PictureInPictureIcon />,
							onSelect: commands.pictureInPicture,
						} satisfies MenuItem,
					]
				: []),
			...(isPhone
				? []
				: [
						{
							label: (isWide ? panelOpen : sheetOpen) ? "Hide side panel" : "Show side panel",
							icon: <SidebarSimpleIcon />,
							shortcut: "]",
							onSelect: () => handlers.current.toggleSidePanel(),
						} satisfies MenuItem,
					]),
			"rename",
			...(canDelete
				? ([
						{ kind: "separator" },
						{
							label: deleteLabel(data),
							icon: <TrashIcon />,
							tone: "destructive",
							onSelect: () => setDialog("delete"),
						},
					] satisfies MenuItem[])
				: []),
		];
		/* RoomPresence still joins on phones. The visible chips live below the player there. */
		return (
			<PageHeader
				className="after:opacity-100 max-md:[&>[data-scroll-x]]:hidden"
				crumbs={crumbs.map((crumb) => ({ label: crumb.name, to: projectPath(teamSlug, crumb.id) }))}
				title={video.title}
				renameLabel="Video title"
				onRename={canEdit ? (next) => handlers.current.rename(next) : undefined}
				titleAccessory={isPhone ? undefined : switcher}
				status={
					<>
						{isPhone ? null : statePill}
						{isPhone ? null : qcChip}
						<RoomPresence
							videoId={videoId}
							store={store}
							selfId={selfId}
							frameRate={frameRate}
							withHours={withHours}
							onSeek={actions.seek}
							hidden={isPhone}
						/>
						{isPhone ? null : reviewStatus}
					</>
				}
				actions={
					isPhone ? undefined : (
						<>
							{!isWide ? (
								<KeyTooltip label="Comments" shortcut="]">
									<Button
										variant="ghost"
										size="sm"
										aria-pressed={sheetOpen}
										onClick={() => setSheetOpen((open) => !open)}
									>
										<ChatCircleTextIcon />
										Comments
									</Button>
								</KeyTooltip>
							) : null}
							<DownloadMenu video={video} />
						</>
					)
				}
				menuLabel="More video actions"
				menu={menu}
			/>
		);
	}, [
		data,
		teamSlug,
		video,
		canEdit,
		canCompare,
		canDelete,
		ready,
		isPhone,
		isWide,
		panelOpen,
		sheetOpen,
		switcher,
		statePill,
		qcChip,
		reviewStatus,
		videoId,
		store,
		selfId,
		frameRate,
		withHours,
		actions.seek,
		openCompare,
		commands.pictureInPicture,
		handlers,
		setDialog,
		setSheetOpen,
	]);

	return { header, switcher, reviewStatus, statePill, qcChip };
}
