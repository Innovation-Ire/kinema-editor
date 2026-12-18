// Home answers one question: what needs me?
// Three sections, each hidden when there's nothing in it: cuts with open
// comments, the newest uploads, and the top-level folders. It doesn't
// restate the sidebar beyond the folder tiles, and has no primary key.

import { queryOptions, useQuery } from "@tanstack/react-query";
import { type ReactNode, useRef, useState } from "react";
import { toast } from "sonner";
import { DriveDialog } from "#/components/editor/project-drive.tsx";
import { MoveDialog } from "#/components/folders/move-dialog.tsx";
import {
	ArrowRightIcon,
	FolderIcon,
	LinkIcon,
	PencilSimpleIcon,
	PlusIcon,
	TrashIcon,
} from "#/components/icons/icons.tsx";
import { SectionHeader } from "#/components/kit/section-header.tsx";
import { EmptyPanel } from "#/components/molecules/empty-panel.tsx";
import { FolderTile } from "#/components/molecules/media/folder-tile.tsx";
import { MediaCard } from "#/components/molecules/media/media-card.tsx";
import { MediaGrid, MediaGridSkeleton } from "#/components/molecules/media/media-grid.tsx";
import { useMediaKeys } from "#/components/molecules/media/media-keys.ts";
import { MediaTable, MediaTableSkeleton } from "#/components/molecules/media/media-table.tsx";
import { type MenuItem, MenuItems } from "#/components/molecules/menu-items.tsx";
import { PageBody } from "#/components/molecules/page-body.tsx";
import { PageHeader } from "#/components/molecules/page-header.tsx";
import {
	CreateFolderDialog,
	DeleteFolderDialog,
	RenameFolderDialog,
} from "#/components/shell/folder-dialogs.tsx";
import { projectPath, videoPath } from "#/components/shell/paths.ts";
import { PageError } from "#/components/shell/route-states.tsx";
import { Button } from "#/components/ui/button.tsx";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import { api } from "#/lib/api.ts";
import { toastApiError } from "#/lib/api-errors.ts";
import { useRegisterCommands } from "#/lib/commands.ts";
import { useFolderCounts, useFolders, useUpdateFolder } from "#/lib/queries/folders.ts";
import { versionLabel } from "#/lib/queries/video.ts";
import { recentVideosQueryOptions } from "#/lib/queries/videos.ts";
import { formatShortcut, useShortcuts } from "#/lib/shortcuts.ts";
import { isStandalone } from "#/lib/standalone.ts";
import { type Folder, type ListResponse, QUERY_KEYS, type VideoExpanded } from "#shared/contract.ts";

const RECENT_LIMIT = 8;
/* Enough recent cuts that a full row of them with open comments is likely. */
const REVIEW_SCAN = 40;
const REVIEW_MAX = 5;

/* Until the inbox API exists: open comments on the latest versions of
   recently active cuts. */
function reviewQueryOptions() {
	return queryOptions({
		queryKey: QUERY_KEYS.videos(`needs-review:${REVIEW_SCAN}`),
		queryFn: ({ signal }) =>
			api<ListResponse<VideoExpanded>>(
				`/api/videos?kind=cut&sort=recent&expand=folder&limit=${REVIEW_SCAN}`,
				{
					signal,
				},
			),
		select: (page) => page.data.filter((video) => video.unresolvedCommentCount > 0).slice(0, REVIEW_MAX),
	});
}

function copyLink(path: string) {
	const url = new URL(path, window.location.origin);
	void navigator.clipboard.writeText(url.toString()).then(
		() => toast.success("Link copied"),
		() => toast.error("Couldn’t copy the link"),
	);
}

type FolderAction = { kind: "rename" | "delete" | "move"; folder: Folder } | null;

export function HomePage({
	teamName,
	teamSlug,
	canEdit,
}: {
	teamName: string;
	teamSlug: string;
	canEdit: boolean;
}) {
	const roots = useFolders(null);
	const counts = useFolderCounts(null).data;
	const review = useQuery(reviewQueryOptions());
	const recent = useQuery(recentVideosQueryOptions(RECENT_LIMIT));
	const updateFolder = useUpdateFolder();
	const [creating, setCreating] = useState(false);
	const [action, setAction] = useState<FolderAction>(null);
	const pageRef = useRef<HTMLDivElement>(null);
	/* J/K and the arrows run on from one section into the next. */
	const keys = useMediaKeys(pageRef, {}, { roving: false });

	const newFolder = () => setCreating(true);
	useShortcuts([
		{
			id: "home.new-folder",
			label: "New folder",
			keys: "Shift+N",
			group: "Page",
			enabled: canEdit,
			run: newFolder,
		},
	]);
	useRegisterCommands("On this page", [
		{
			id: "home.new-folder",
			label: "New folder",
			icon: <PlusIcon />,
			shortcut: "Shift+N",
			disabled: !canEdit,
			run: newFolder,
		},
	]);

	const folders = roots.data?.data ?? [];
	const reviewVideos = review.data ?? [];
	const recentVideos = recent.data?.data ?? [];
	const emptyTeam = roots.isSuccess && folders.length === 0;

	const folderMenu = (folder: Folder): MenuItem[] => {
		const copy: MenuItem = {
			label: "Copy link",
			icon: <LinkIcon />,
			onSelect: () => copyLink(projectPath(teamSlug, folder.id)),
		};
		if (!canEdit) return [copy];
		return [
			{ label: "Rename…", icon: <PencilSimpleIcon />, onSelect: () => setAction({ kind: "rename", folder }) },
			{ label: "Move to…", icon: <ArrowRightIcon />, onSelect: () => setAction({ kind: "move", folder }) },
			copy,
			{ kind: "separator" },
			{
				label: "Delete folder…",
				icon: <TrashIcon />,
				tone: "destructive",
				onSelect: () => setAction({ kind: "delete", folder }),
			},
		];
	};

	let reviewBody: ReactNode = null;
	if (review.isPending) reviewBody = <MediaGridSkeleton cards={4} />;
	else if (review.isError)
		reviewBody = (
			<PageError error={review.error} retrying={review.isRefetching} onRetry={() => void review.refetch()} />
		);
	else if (reviewVideos.length > 0)
		reviewBody = (
			<MediaGrid label="Needs your review" limit="row">
				{reviewVideos.map((video) => (
					<MediaCard
						key={video.id}
						video={video}
						href={videoPath(teamSlug, video.id)}
						meta={
							<span className="truncate">
								{versionLabel(video)} · {video.unresolvedCommentCount} open
								{video.folder ? ` · ${video.folder.name}` : ""}
							</span>
						}
					/>
				))}
			</MediaGrid>
		);

	let recentBody: ReactNode = null;
	if (recent.isPending) recentBody = <MediaTableSkeleton rows={RECENT_LIMIT} />;
	else if (recent.isError)
		recentBody = (
			<PageError error={recent.error} retrying={recent.isRefetching} onRetry={() => void recent.refetch()} />
		);
	else if (recentVideos.length > 0)
		recentBody = (
			<MediaTable
				label="Recent uploads"
				columns={["uploader", "version", "status", "age"]}
				videos={recentVideos}
				hrefFor={(video) => videoPath(teamSlug, video.id)}
				secondLine={(video) => (video as VideoExpanded).folder?.name ?? null}
			/>
		);

	let foldersBody: ReactNode = null;
	if (roots.isPending) foldersBody = <MediaGridSkeleton folders={4} cards={0} />;
	else if (roots.isError)
		foldersBody = (
			<PageError error={roots.error} retrying={roots.isRefetching} onRetry={() => void roots.refetch()} />
		);
	else if (folders.length > 0)
		foldersBody = (
			<MediaGrid
				label="Folders"
				folders={folders.map((folder) => (
					<FolderTile
						key={folder.id}
						folder={folder}
						href={projectPath(teamSlug, folder.id)}
						counts={counts?.get(folder.id)}
						menu={<MenuItems items={folderMenu(folder)} />}
					/>
				))}
			/>
		);

	return (
		<>
			<PageHeader title="Home" phoneBack={false} actions={canEdit && isStandalone() && <DriveDialog />} />
			<PageBody width="fluid">
				{emptyTeam ? (
					<EmptyPanel
						icon={<FolderIcon />}
						title="Start with a folder"
						description="Folders hold cuts and the raw footage they were edited from."
						action={
							canEdit ? (
								<Button variant="secondary" onClick={newFolder}>
									<PlusIcon />
									New folder
								</Button>
							) : null
						}
					/>
				) : (
					// biome-ignore lint/a11y/noStaticElementInteractions: J/K and the arrows carry focus from one list into the next; the lists' links are the controls
					<div ref={pageRef} onKeyDown={keys.onKeyDown} className="flex flex-col gap-8">
						{reviewBody ? <Section title="Needs your review">{reviewBody}</Section> : null}
						{recentBody ? <Section title="Recent uploads">{recentBody}</Section> : null}
						{foldersBody ? (
							<Section
								title="Folders"
								action={
									canEdit ? (
										<KeyTooltip label="New folder" shortcut={formatShortcut("Shift+N")}>
											<Button
												variant="ghost"
												size="icon-xs"
												className="relative after:absolute after:-inset-1.5"
												aria-label="New folder"
												onClick={newFolder}
											>
												<PlusIcon />
											</Button>
										</KeyTooltip>
									) : null
								}
							>
								{foldersBody}
							</Section>
						) : null}
					</div>
				)}

				<CreateFolderDialog parentId={null} open={creating} onOpenChange={setCreating} />
				{action?.kind === "rename" ? (
					<RenameFolderDialog project={action.folder} onClose={() => setAction(null)} />
				) : null}
				{action?.kind === "delete" ? (
					<DeleteFolderDialog project={action.folder} onClose={() => setAction(null)} />
				) : null}
				{action?.kind === "move" ? (
					<MoveDialog
						subject={{
							kind: "folder",
							folderId: action.folder.id,
							label: `“${action.folder.name}”`,
							fromParentId: action.folder.parentId,
						}}
						teamName={teamName}
						startTrail={[]}
						pending={false}
						onClose={() => setAction(null)}
						onMove={(targetId) => {
							const folder = action.folder;
							setAction(null);
							updateFolder.mutate(
								{ folder, parentId: targetId },
								{ onError: (error) => toastApiError(`Couldn’t move “${folder.name}”`, error) },
							);
						}}
					/>
				) : null}
			</PageBody>
		</>
	);
}

function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
	return (
		<section aria-label={title} className="flex flex-col gap-3">
			<SectionHeader title={title} action={action} className="items-center" />
			{children}
		</section>
	);
}
