// A folder: the header with Upload, a toolbar
// that decides what shows (All / Cuts / Raw / Photos, filters, sort, grid or list),
// and one grid of subfolders then videos. Files dropped anywhere upload
// here (or into the folder under the pointer); cards and tiles drag onto
// folders to move.

import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { type ChangeEvent, type ReactNode, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
	AddToCollectionMenu,
	type CollectionDraft,
	CreateCollectionDialog,
	folderViewDraft,
} from "#/components/collections/collection-dialogs.tsx";
import { DriveDialog, DriveFiles, type DriveListing } from "#/components/editor/project-drive.tsx";
import { ConformDialog } from "#/components/folders/conform-dialog.tsx";
import { isVideoFile, type MovePayload } from "#/components/folders/dnd.ts";
import {
	applyFilters,
	type FolderFilter,
	filterFields,
	filterId,
	filterOptions,
} from "#/components/folders/folder-filters.ts";
import { pluralize, videoFileName } from "#/components/folders/format.ts";
import { MoveDialog, type MoveSubject } from "#/components/folders/move-dialog.tsx";
import { FOLDER_SORTS, sortFolders, sortVideos } from "#/components/folders/sort.ts";
import { UploadDialog, type UploadDialogRequest } from "#/components/folders/upload-dialog.tsx";
import {
	canDownload,
	type VideoMenuActions,
	VideoMenuItems,
	WORKFLOW_LABELS,
} from "#/components/folders/video-menu.tsx";
import {
	ArrowRightIcon,
	CheckCircleIcon,
	DownloadIcon,
	FilmStripIcon,
	FolderIcon,
	LinkIcon,
	PencilSimpleIcon,
	PlusIcon,
	SlidersHorizontalIcon,
	StackIcon,
	TrashIcon,
	UploadIcon,
} from "#/components/icons/icons.tsx";
import { ConfirmDialog } from "#/components/kit/confirm-dialog.tsx";
import { RemovableChip } from "#/components/kit/removable-chip.tsx";
import { SheetDialogBody, SheetDialogContent, SheetDialogHeader } from "#/components/kit/sheet-dialog.tsx";
import { EmptyPanel } from "#/components/molecules/empty-panel.tsx";
import { FilterBar } from "#/components/molecules/filter-bar.tsx";
import { FloatingActionBar } from "#/components/molecules/floating-action-bar.tsx";
import { type DropFolder, DropOverlay, usePageDrop } from "#/components/molecules/media/drop-overlay.tsx";
import { FolderTile } from "#/components/molecules/media/folder-tile.tsx";
import { MediaCard } from "#/components/molecules/media/media-card.tsx";
import { MediaGrid, MediaGridSkeleton } from "#/components/molecules/media/media-grid.tsx";
import { useMediaSelection } from "#/components/molecules/media/media-selection.ts";
import { type MediaColumn, MediaTable } from "#/components/molecules/media/media-table.tsx";
import { type MenuItem, MenuItems } from "#/components/molecules/menu-items.tsx";
import { PageBody } from "#/components/molecules/page-body.tsx";
import { PageHeader, type PageHeaderMenuItem } from "#/components/molecules/page-header.tsx";
import { PageToolbar } from "#/components/molecules/page-toolbar.tsx";
import {
	SortMenu,
	useViewPreference,
	type ViewMode,
	ViewToggle,
} from "#/components/molecules/view-controls.tsx";
import {
	CreateFolderDialog,
	DeleteFolderDialog,
	RenameFolderDialog,
} from "#/components/shell/folder-dialogs.tsx";
import { projectPath, videoPath } from "#/components/shell/paths.ts";
import { PageError, PageState } from "#/components/shell/route-states.tsx";
import { Button } from "#/components/ui/button.tsx";
import { CopyButton } from "#/components/ui/copy-button.tsx";
import { Dialog, DialogTrigger } from "#/components/ui/dialog.tsx";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "#/components/ui/dropdown-menu.tsx";
import { ToggleGroup, ToggleGroupItem } from "#/components/ui/toggle-group.tsx";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import { ApiRequestError } from "#/lib/api.ts";
import { apiErrorText, toastApiError } from "#/lib/api-errors.ts";
import { useRegisterCommands } from "#/lib/commands.ts";
import { editorApi, editorKey, editorPath, useEditorSession } from "#/lib/queries/editor.ts";
import {
	type FolderPage as FolderPageData,
	useFolder,
	useFolderCounts,
	useUpdateFolder,
} from "#/lib/queries/folders.ts";
import { useTeam } from "#/lib/queries/team.ts";
import { downloadVideo, useDeleteVideos, useUpdateVideos, useVariantCounts } from "#/lib/queries/videos.ts";
import { useCanEdit } from "#/lib/queries/whoami.ts";
import { formatShortcut, useShortcuts } from "#/lib/shortcuts.ts";
import { isStandalone } from "#/lib/standalone.ts";
import { useUploadQueue } from "#/lib/upload/queue-store.ts";
import { useDocumentTitle } from "#/lib/use-document-title.ts";
import { useMobileViewport } from "#/lib/use-mobile-viewport.ts";
import {
	type Folder as Project,
	type Video,
	WORKFLOW_STATUSES,
	type WorkflowStatus,
} from "#shared/contract.ts";

export type FolderTab = "all" | "cuts" | "raw" | "photos";
export const FOLDER_TABS: readonly FolderTab[] = ["all", "cuts", "raw", "photos"];

import { isPhoto, MEDIA_ACCEPT, photoType } from "#shared/photos.ts";

const TAB_LABELS: Record<FolderTab, string> = { all: "All", cuts: "Cuts", raw: "Raw", photos: "Photos" };
const TAB_NOUNS: Record<FolderTab, string> = {
	all: "files",
	cuts: "cuts",
	raw: "raw clips",
	photos: "photos",
};

/* Raw clips compare by metadata, cuts by who and when. */
const TABLE_COLUMNS: Record<FolderTab, readonly MediaColumn[]> = {
	all: ["length", "version", "uploader", "status", "uploaded"],
	cuts: ["length", "version", "uploader", "status", "uploaded"],
	raw: ["length", "size", "format", "status", "uploaded"],
	photos: ["size", "format", "uploader", "status", "uploaded"],
};

/** Raw clips are known by file name, cuts by title. */
function name(video: Video) {
	return video.kind === "raw" ? videoFileName(video) : video.title;
}

function copyLink(path: string) {
	const url = new URL(path, window.location.origin);
	void navigator.clipboard.writeText(url.toString()).then(
		() => toast.success("Link copied"),
		() => toast.error("Couldn’t copy the link"),
	);
}

export function FolderPage({
	teamSlug,
	projectId,
	tab,
	onTabChange,
}: {
	teamSlug: string;
	projectId: string;
	tab: FolderTab;
	onTabChange: (tab: FolderTab) => void;
}) {
	const { data, error, isPending, isFetching, refetch } = useFolder(projectId);
	useDocumentTitle(data?.folder.name);
	if (data) {
		return (
			<ProjectView key={projectId} data={data} teamSlug={teamSlug} tab={tab} onTabChange={onTabChange} />
		);
	}
	let content: ReactNode;
	let title: string | undefined = "Folder";
	if (isPending) {
		content = <MediaGridSkeleton folders={2} cards={8} />;
		title = undefined;
	} else if (error instanceof ApiRequestError && (error.status === 404 || error.status === 403)) {
		title = "Folder not found";
		content = (
			<PageState
				icon={<FolderIcon />}
				title="Folder not found"
				description="It may have been deleted or moved somewhere you can’t see."
				action={
					<Button variant="secondary" render={<Link to="/t/$teamSlug" params={{ teamSlug }} />}>
						Go home
					</Button>
				}
			/>
		);
	} else {
		content = <PageError error={error} retrying={isFetching} onRetry={() => void refetch()} />;
	}
	return (
		<>
			<PageHeader title={title} />
			<PageBody width="fluid">{content}</PageBody>
		</>
	);
}

type FolderDialog =
	| { kind: "create" }
	| { kind: "rename"; project: Project }
	| { kind: "delete"; project: Project; isCurrent: boolean };

function ProjectView({
	data,
	teamSlug,
	tab,
	onTabChange,
}: {
	data: FolderPageData;
	teamSlug: string;
	tab: FolderTab;
	onTabChange: (tab: FolderTab) => void;
}) {
	const { folder: project, children } = data;
	const navigate = useNavigate();
	const canEdit = useCanEdit();
	const isPhone = useMobileViewport();
	const teamName = useTeam().data?.team.name ?? "Home";
	const queue = useUploadQueue();
	const updateFolder = useUpdateFolder();
	const updateVideos = useUpdateVideos(project.id);
	const deleteVideos = useDeleteVideos(project.id);
	const counts = useFolderCounts(project.id, { enabled: children.length > 0 }).data;
	const session = useEditorSession(isStandalone() && canEdit);
	const drive = useQuery({
		queryKey: [...(session.data ? editorKey(session.data) : ["editor"]), "drive-files", project.id],
		queryFn: ({ signal }) =>
			editorApi<DriveListing>(`${editorPath("projects", project.id)}/drive/files`, { signal }),
		enabled: isStandalone() && canEdit && session.data?.user?.role === "owner",
		retry: false,
		gcTime: 0,
	});

	const [sort, setSort] = useViewPreference("folder.sort", "newest", FOLDER_SORTS);
	const [view, setView] = useViewPreference<ViewMode>(`folder.view.${tab}`, tab === "raw" ? "list" : "grid", [
		"grid",
		"list",
	]);
	const [filters, setFilters] = useState<FolderFilter[]>([]);
	const [pendingUpload, setPendingUpload] = useState<{ files: File[]; target: DropFolder } | null>(null);
	const [folderDialog, setFolderDialog] = useState<FolderDialog | null>(null);
	const [moveSubject, setMoveSubject] = useState<MoveSubject | null>(null);
	const [deleting, setDeleting] = useState<Video[] | null>(null);
	const [collectionDraft, setCollectionDraft] = useState<CollectionDraft | null>(null);
	const [conformOpen, setConformOpen] = useState(false);
	const pickerRef = useRef<HTMLInputElement>(null);
	const resumePickerRef = useRef<HTMLInputElement>(null);
	const resumeTargetRef = useRef<Video | null>(null);

	const crumbs = data.path.filter((crumb) => crumb.id !== project.id);
	const parent = crumbs.at(-1) ?? null;

	/* Filters narrow every tab, so each tab's count is what it shows. */
	const filtered = useMemo(() => applyFilters(data.videos, filters), [data.videos, filters]);
	const byTab = useMemo(() => {
		const groups: Record<FolderTab, Video[]> = { all: [...filtered], cuts: [], raw: [], photos: [] };
		for (const video of filtered) {
			const photo = isPhoto(video.codec) || isPhoto(video.source.contentType);
			groups[photo ? "photos" : video.kind === "raw" ? "raw" : "cuts"].push(video);
		}
		return groups;
	}, [filtered]);
	/* Folders show under All while nothing filters the videos. */
	const showFolders = tab === "all" && filters.length === 0;
	const folders = useMemo(() => (showFolders ? sortFolders(children) : []), [children, showFolders]);
	const videos = useMemo(() => sortVideos(byTab[tab], sort, name), [byTab, sort, tab]);
	const allCuts = useMemo(() => data.videos.filter((video) => video.kind === "cut"), [data.videos]);
	/* "3 looks" on a cut whose current version has named variants. */
	const looks = useVariantCounts(project.id, allCuts);
	const remote = useMemo(() => {
		const files = filters.length ? [] : [...(drive.data?.files ?? [])];
		if (sort === "size") files.sort((a, b) => b.bytes - a.bytes);
		if (sort === "oldest") files.sort((a, b) => a.createdAt - b.createdAt);
		if (sort === "newest") files.sort((a, b) => b.createdAt - a.createdAt);
		return {
			all: files,
			photos: files.filter((file) => photoType({ name: file.name, type: file.mimeType ?? "" })),
			raw: files.filter((file) => file.mimeType?.startsWith("video/")),
			cuts: [],
		};
	}, [drive.data, filters, sort]);
	const showDrive = drive.data?.linked && (remote[tab].length > 0 || showFolders);
	const tabCounts: Record<FolderTab, number> = {
		all: (filters.length === 0 ? children.length : 0) + filtered.length + remote.all.length,
		cuts: byTab.cuts.length,
		photos: byTab.photos.length + remote.photos.length,
		raw: byTab.raw.length + remote.raw.length,
	};

	const orderedIds = useMemo(() => videos.map((video) => video.id), [videos]);
	const selection = useMediaSelection(orderedIds, `${project.id}:${tab}`);
	const selected = videos.filter((video) => selection.selectedIds.has(video.id));
	const selecting = selected.length > 0;
	const selectedCuts = selected.filter((video) => video.kind === "cut");

	const here: DropFolder = { id: project.id, name: project.name };
	const dialogOpen =
		pendingUpload !== null ||
		folderDialog !== null ||
		moveSubject !== null ||
		deleting !== null ||
		collectionDraft !== null ||
		conformOpen;

	const openUpload = (files: File[], target: DropFolder) => {
		if (!canEdit) return;
		const accepted = files.filter(isVideoFile);
		const skipped = files.length - accepted.length;
		if (skipped > 0) {
			toast.error(
				skipped === files.length
					? "Choose video, JPEG, PNG or WebP files"
					: `Skipped ${pluralize(skipped, "file")} of an unsupported type`,
			);
		}
		if (accepted.length > 0) setPendingUpload({ files: accepted, target });
	};

	/* Moves and status changes go through the bulk endpoint: all or nothing. */
	const moveVideos = (videoIds: readonly string[], targetId: string, targetName: string) => {
		updateVideos.mutate(
			{ videoIds, patch: { folderId: targetId } },
			{
				onSuccess: () => toast.success(`Moved ${pluralize(videoIds.length, "video")} to “${targetName}”`),
				onError: (error) => toastApiError("Couldn’t move", error),
			},
		);
		selection.clear();
	};

	const moveFolder = (folder: Project, targetId: string | null, targetName: string) => {
		updateFolder.mutate(
			{ folder, parentId: targetId },
			{
				onSuccess: () => toast.success(`Moved “${folder.name}” to “${targetName}”`),
				onError: (error) => toastApiError(`Couldn’t move “${folder.name}”`, error),
			},
		);
	};

	const setWorkflow = (videoIds: readonly string[], workflowStatus: WorkflowStatus) => {
		updateVideos.mutate(
			{ videoIds, patch: { workflowStatus } },
			{ onError: (error) => toastApiError("Couldn’t update the status", error) },
		);
	};

	const download = (list: readonly Video[]) => {
		for (const video of list.filter(canDownload)) {
			downloadVideo(video).catch((error: unknown) =>
				toastApiError(`Couldn’t download “${name(video)}”`, error),
			);
		}
	};

	const onDropMove = (payload: MovePayload, target: DropFolder) => {
		if (payload.kind === "videos") {
			moveVideos(payload.videoIds, target.id, target.name);
			return;
		}
		const folder =
			payload.folderId === project.id ? project : children.find((child) => child.id === payload.folderId);
		if (folder) moveFolder(folder, target.id, target.name);
	};

	const { files: dropTarget } = usePageDrop({
		enabled: canEdit && !dialogOpen,
		folder: here,
		onFiles: openUpload,
		onMove: onDropMove,
	});

	const onPicked = (event: ChangeEvent<HTMLInputElement>) => {
		const files = Array.from(event.target.files ?? []);
		event.target.value = "";
		openUpload(files, here);
	};

	const onResumePicked = (event: ChangeEvent<HTMLInputElement>) => {
		const file = event.target.files?.[0];
		event.target.value = "";
		const video = resumeTargetRef.current;
		resumeTargetRef.current = null;
		if (!file || !video) return;
		const expected = video.source;
		if (
			expected.filename &&
			(expected.filename !== file.name || (expected.sizeBytes ?? file.size) !== file.size)
		) {
			toast.error("That’s a different file", {
				description: `This video’s original is “${expected.filename}”. Pick that file to carry on.`,
			});
			return;
		}
		queue.resumeInto({ video, file, teamSlug });
	};

	const videoActions: VideoMenuActions = {
		onDownload: (video) => download([video]),
		onWorkflow: (video, status) => setWorkflow([video.id], status),
		onMove: (video) =>
			setMoveSubject({
				kind: "videos",
				videoIds: [video.id],
				label: `“${name(video)}”`,
				fromProjectId: project.id,
			}),
		onResume: (video) => {
			resumeTargetRef.current = video;
			resumePickerRef.current?.click();
		},
		onDelete: (video) => setDeleting([video]),
	};

	const upload = () => pickerRef.current?.click();
	const newFolder = () => setFolderDialog({ kind: "create" });
	const copyThisLink = () => copyLink(projectPath(teamSlug, project.id));
	const deleteThisFolder = () => setFolderDialog({ kind: "delete", project, isCurrent: true });
	const moveThisFolder = () =>
		setMoveSubject({
			kind: "folder",
			folderId: project.id,
			label: `“${project.name}”`,
			fromParentId: project.parentId,
		});
	const moveSelection = () =>
		setMoveSubject({
			kind: "videos",
			videoIds: selected.map((video) => video.id),
			label: pluralize(selected.length, "video"),
			fromProjectId: project.id,
		});

	useShortcuts([
		{ id: "folder.upload", label: "Upload", keys: "U", group: "Page", enabled: canEdit, run: upload },
		{
			id: "folder.new",
			label: "New folder",
			keys: "Shift+N",
			group: "Page",
			enabled: canEdit,
			run: newFolder,
		},
		{
			id: "folder.move",
			label: selecting ? "Move selection" : "Move folder",
			keys: "Shift+M",
			group: "Page",
			enabled: canEdit,
			run: () => (selecting ? moveSelection() : moveThisFolder()),
		},
		{ id: "folder.tab.all", label: "Show all", keys: "1", group: "Lists", run: () => onTabChange("all") },
		{ id: "folder.tab.cuts", label: "Show cuts", keys: "2", group: "Lists", run: () => onTabChange("cuts") },
		{
			id: "folder.tab.raw",
			label: "Show raw clips",
			keys: "3",
			group: "Lists",
			run: () => onTabChange("raw"),
		},
		{
			id: "folder.tab.photos",
			label: "Show photos",
			keys: "4",
			group: "Lists",
			run: () => onTabChange("photos"),
		},
		{
			id: "selection.all",
			label: "Select all",
			keys: "Mod+A",
			group: "Lists",
			enabled: canEdit && videos.length > 0,
			run: (event) => {
				event.preventDefault();
				selection.selectAll();
			},
		},
		{
			id: "selection.delete",
			label: "Delete selection",
			keys: ["Backspace", "Delete"],
			group: "Lists",
			enabled: canEdit && selecting,
			run: () => setDeleting(selected),
		},
	]);

	useRegisterCommands("In this folder", [
		{
			id: "folder.upload",
			label: "Upload",
			icon: <UploadIcon />,
			shortcut: "U",
			disabled: !canEdit,
			run: upload,
		},
		{
			id: "folder.new",
			label: "New folder",
			icon: <PlusIcon />,
			shortcut: "Shift+N",
			hint: project.name,
			disabled: !canEdit,
			run: newFolder,
		},
		{
			id: "folder.rename",
			label: "Rename folder",
			icon: <PencilSimpleIcon />,
			shortcut: "F2",
			hint: project.name,
			disabled: !canEdit,
			run: () => setFolderDialog({ kind: "rename", project }),
		},
		{
			id: "folder.move",
			label: "Move folder to…",
			icon: <ArrowRightIcon />,
			hint: project.name,
			disabled: !canEdit,
			run: moveThisFolder,
		},
		{ id: "folder.copy-link", label: "Copy link to folder", icon: <LinkIcon />, run: copyThisLink },
		{
			id: "folder.conform",
			label: "Download proxies + conform map…",
			icon: <DownloadIcon />,
			hint: project.name,
			run: () => setConformOpen(true),
		},
		{
			id: "folder.delete",
			label: "Delete folder…",
			icon: <TrashIcon />,
			hint: project.name,
			disabled: !canEdit,
			run: deleteThisFolder,
		},
	]);

	const conformItem: PageHeaderMenuItem = {
		label: "Download proxies + conform map…",
		icon: <DownloadIcon />,
		onSelect: () => setConformOpen(true),
	};
	const headerMenu: PageHeaderMenuItem[] = canEdit
		? [
				{ label: "New folder", icon: <PlusIcon />, shortcut: "Shift+N", onSelect: newFolder },
				"rename",
				{ label: "Move to…", icon: <ArrowRightIcon />, shortcut: "Shift+M", onSelect: moveThisFolder },
				{ label: "Copy link", icon: <LinkIcon />, onSelect: copyThisLink },
				conformItem,
				...(isStandalone()
					? []
					: [
							{
								label: "Save as smart collection…",
								icon: <StackIcon />,
								onSelect: () => setCollectionDraft(folderViewDraft(project, tab, filters)),
							},
						]),
				{ kind: "separator" },
				{ label: "Delete folder…", icon: <TrashIcon />, tone: "destructive", onSelect: deleteThisFolder },
			]
		: [{ label: "Copy link", icon: <LinkIcon />, onSelect: copyThisLink }, conformItem];

	const folderMenu = (folder: Project): MenuItem[] => {
		const copy: MenuItem = {
			label: "Copy link",
			icon: <LinkIcon />,
			onSelect: () => copyLink(projectPath(teamSlug, folder.id)),
		};
		if (!canEdit) return [copy];
		return [
			{
				label: "Rename…",
				icon: <PencilSimpleIcon />,
				onSelect: () => setFolderDialog({ kind: "rename", project: folder }),
			},
			{
				label: "Move to…",
				icon: <ArrowRightIcon />,
				onSelect: () =>
					setMoveSubject({
						kind: "folder",
						folderId: folder.id,
						label: `“${folder.name}”`,
						fromParentId: folder.parentId,
					}),
			},
			copy,
			{ kind: "separator" },
			{
				label: "Delete folder…",
				icon: <TrashIcon />,
				tone: "destructive",
				onSelect: () => setFolderDialog({ kind: "delete", project: folder, isCurrent: false }),
			},
		];
	};

	/* A drag of a selected item moves the whole selection. */
	const dragFor = (video: Video) => {
		if (!canEdit) return null;
		const inSelection = selection.selectedIds.has(video.id);
		return {
			payload: { kind: "videos" as const, videoIds: inSelection ? [...selection.selectedIds] : [video.id] },
			count: inSelection ? selection.selectedIds.size : 1,
			fromFolderId: project.id,
		};
	};

	const options = useMemo(() => filterOptions(data.videos), [data.videos]);
	const filterBar = (
		<FilterBar
			fields={filterFields(options, filters)}
			onAddFilter={(id) => {
				const option = options.find((entry) => filterId(entry) === id);
				if (option) setFilters((current) => [...current, option]);
			}}
		>
			{filters.map((filter) => (
				<RemovableChip
					key={filterId(filter)}
					className="shrink-0"
					removeLabel={`Remove filter ${filter.label}`}
					onRemove={() =>
						setFilters((current) => current.filter((entry) => filterId(entry) !== filterId(filter)))
					}
				>
					{filter.label}
				</RemovableChip>
			))}
		</FilterBar>
	);
	const viewControls = (
		<>
			<SortMenu
				value={sort}
				onChange={setSort}
				options={data.videos.length ? FOLDER_SORTS : FOLDER_SORTS.filter((option) => option !== "length")}
			/>
			<ViewToggle value={view} onChange={setView} />
		</>
	);
	const isEmpty = children.length === 0 && data.videos.length === 0;
	const deleteCount = deleting?.length ?? 0;

	let content: ReactNode;
	if (!folders.length && !videos.length && showDrive) {
		content = null;
	} else if (isEmpty && (drive.isLoading || (session.isLoading && isStandalone()))) {
		content = <MediaGridSkeleton folders={0} cards={4} />;
	} else if (isEmpty && tab === "all" && !filters.length) {
		content = canEdit ? (
			<EmptyPanel
				drop
				title="Drop photos or videos anywhere on this page"
				description={
					<>
						Camera originals upload faster with <code className="font-mono">kinema upload</code>
					</>
				}
				action={
					<CopyButton
						value={`kinema upload <files…> --folder ${project.id}`}
						variant="ghost"
						size="sm"
						aria-label="Copy the upload command"
					/>
				}
			/>
		) : (
			<EmptyPanel
				icon={<FolderIcon />}
				title="Nothing here yet"
				description="No one has uploaded to this folder."
			/>
		);
	} else if (folders.length === 0 && videos.length === 0) {
		content = (
			<p className="flex flex-wrap items-center gap-x-1.5 text-regular text-muted-foreground">
				{filters.length > 0 ? `No ${TAB_NOUNS[tab]} match these filters` : `No ${TAB_NOUNS[tab]} here yet`}
				{filters.length > 0 ? (
					<>
						<span aria-hidden>·</span>
						<Button variant="link" size="inline" onClick={() => setFilters([])}>
							Clear filters
						</Button>
					</>
				) : null}
			</p>
		);
	} else if (view === "list") {
		content = (
			<MediaTable
				label={project.name}
				columns={TABLE_COLUMNS[tab]}
				folders={folders.map((folder) => ({
					id: folder.id,
					name: folder.name,
					parentId: folder.parentId,
					href: projectPath(teamSlug, folder.id),
					counts: counts?.get(folder.id),
					menu: <MenuItems items={folderMenu(folder)} />,
				}))}
				videos={videos}
				hrefFor={(video) => videoPath(teamSlug, video.id)}
				menuFor={(video) => <VideoMenuItems video={video} canEdit={canEdit} actions={videoActions} />}
				dragFor={dragFor}
				selectable={canEdit}
				selectedIds={selection.selectedIds}
				onSelect={selection.toggle}
				onSelectAll={selected.length === videos.length ? selection.clear : selection.selectAll}
				onExtend={canEdit ? (to, from) => selection.extendTo(to, from) : undefined}
				sort={sort}
				onSortChange={setSort}
			/>
		);
	} else {
		content = (
			<MediaGrid
				label={project.name}
				onToggle={canEdit ? (id) => selection.toggle(id, false) : undefined}
				onExtend={canEdit ? (to, from) => selection.extendTo(to, from) : undefined}
				folders={
					folders.length > 0
						? folders.map((folder) => (
								<FolderTile
									key={folder.id}
									folder={folder}
									href={projectPath(teamSlug, folder.id)}
									counts={counts?.get(folder.id)}
									draggable={canEdit}
									menu={<MenuItems items={folderMenu(folder)} />}
								/>
							))
						: null
				}
			>
				{videos.length > 0
					? videos.map((video) => (
							<MediaCard
								key={video.id}
								video={video}
								href={videoPath(teamSlug, video.id)}
								looks={looks.get(video.id)}
								selectable={canEdit}
								selected={selection.selectedIds.has(video.id)}
								selecting={selecting}
								onSelectChange={(_next, range) => selection.toggle(video.id, range)}
								menu={<VideoMenuItems video={video} canEdit={canEdit} actions={videoActions} />}
								drag={dragFor(video)}
							/>
						))
					: null}
			</MediaGrid>
		);
	}

	return (
		<>
			{/* primitive-exception: the browser's file picker has no primitive.
			    Hidden; the Upload key (U) opens it. */}
			<input ref={pickerRef} type="file" accept={MEDIA_ACCEPT} multiple hidden onChange={onPicked} />
			{/* primitive-exception: the resume picker, opened from a card's ⋯. */}
			<input ref={resumePickerRef} type="file" accept={MEDIA_ACCEPT} hidden onChange={onResumePicked} />

			<PageHeader
				crumbs={crumbs.map((crumb) => ({ label: crumb.name, to: projectPath(teamSlug, crumb.id) }))}
				title={project.name}
				renameLabel="Folder name"
				onRename={
					canEdit
						? (next) =>
								updateFolder.mutateAsync({ folder: project, name: next }).catch((error: unknown) => {
									toastApiError(`Couldn’t rename “${project.name}”`, error);
									throw error;
								})
						: undefined
				}
				actions={
					canEdit ? (
						<>
							{isStandalone() && (
								<>
									<DriveDialog compact={isPhone} projectId={project.id} linked={drive.data?.linked} />
									<Button
										size="sm"
										variant="primary"
										render={
											<Link to="/t/$teamSlug/editor" params={{ teamSlug }} search={{ project: project.id }} />
										}
									>
										{isPhone ? (
											"Edit"
										) : (
											<>
												<FilmStripIcon />
												Start edit
											</>
										)}
									</Button>
								</>
							)}
							<KeyTooltip label="Upload" shortcut={formatShortcut("U")} side="bottom">
								{isPhone ? (
									<Button variant="ghost" size="icon-lg" aria-label="Upload" onClick={upload}>
										<UploadIcon />
									</Button>
								) : (
									<Button variant={isStandalone() ? "secondary" : "primary"} size="sm" onClick={upload}>
										<UploadIcon />
										Upload
									</Button>
								)}
							</KeyTooltip>
						</>
					) : null
				}
				menuLabel="More for this folder"
				menu={headerMenu}
			/>
			{isEmpty && !remote.all.length && !filters.length ? null : (
				<PageToolbar
					label="Folder view"
					className="h-12 gap-5 max-md:gap-1 max-md:pr-2"
					start={
						<>
							<ToggleGroup<FolderTab>
								underline
								aria-label="Show"
								size="md"
								className="gap-5 max-md:gap-3"
								value={[tab]}
								onValueChange={(next) => {
									if (next[0]) onTabChange(next[0]);
								}}
							>
								{FOLDER_TABS.map((value) => (
									<ToggleGroupItem<FolderTab> key={value} value={value} className="text-small">
										{TAB_LABELS[value]}
										<span className="text-mini font-normal text-muted-foreground tabular-nums max-md:sr-only">
											{tabCounts[value]}
										</span>
									</ToggleGroupItem>
								))}
							</ToggleGroup>
							{isPhone || isEmpty ? null : filterBar}
						</>
					}
					end={
						isPhone ? (
							<Dialog>
								<DialogTrigger
									render={
										<Button
											variant="ghost"
											size="icon-lg"
											className="size-11"
											aria-label="Folder view options"
										/>
									}
								>
									<SlidersHorizontalIcon />
									{filters.length || null}
								</DialogTrigger>
								<SheetDialogContent>
									<SheetDialogHeader title="Folder view" />
									<SheetDialogBody className="flex flex-col gap-4 pb-6">
										<div className="flex items-center justify-between [&_button]:min-h-11 [&_button]:min-w-11 [&_[data-slot=toggle-group]]:h-12">
											{viewControls}
										</div>
										{!isEmpty && <div className="[&>div]:flex-wrap [&_button]:min-h-11">{filterBar}</div>}
									</SheetDialogBody>
								</SheetDialogContent>
							</Dialog>
						) : (
							viewControls
						)
					}
				/>
			)}
			<PageBody width="fluid">
				{content}
				{drive.error && <PageError error={drive.error} onRetry={() => void drive.refetch()} />}
				{showDrive && session.data && drive.data && (
					<DriveFiles
						session={session.data}
						projectId={project.id}
						listing={drive.data}
						files={remote[tab]}
						view={view}
					/>
				)}

				<FloatingActionBar
					count={selected.length}
					onClear={selection.clear}
					actions={
						<>
							{selectedCuts.length > 0 ? (
								<DropdownMenu>
									<DropdownMenuTrigger render={<Button variant="ghost" size="sm" />}>
										<CheckCircleIcon />
										Status
									</DropdownMenuTrigger>
									<DropdownMenuContent side="top" align="start" className="min-w-44">
										{WORKFLOW_STATUSES.map((status) => (
											<DropdownMenuItem
												key={status}
												onClick={() =>
													setWorkflow(
														selectedCuts.map((video) => video.id),
														status,
													)
												}
											>
												{WORKFLOW_LABELS[status]}
											</DropdownMenuItem>
										))}
									</DropdownMenuContent>
								</DropdownMenu>
							) : null}
							<Button variant="ghost" size="sm" onClick={moveSelection}>
								<ArrowRightIcon />
								Move
							</Button>
							{!isStandalone() && (
								<AddToCollectionMenu
									teamSlug={teamSlug}
									videoIds={selected.map((video) => video.id)}
									onAdded={selection.clear}
								/>
							)}
							<Button
								variant="ghost"
								size="sm"
								disabled={!selected.some(canDownload)}
								onClick={() => download(selected)}
							>
								<DownloadIcon />
								Download
							</Button>
							<Button variant="destructive" size="sm" onClick={() => setDeleting(selected)}>
								<TrashIcon />
								Delete
							</Button>
						</>
					}
				/>
			</PageBody>

			<DropOverlay target={dropTarget} />

			{conformOpen ? (
				<ConformDialog
					folderId={project.id}
					folderName={project.name}
					canEdit={canEdit}
					onClose={() => setConformOpen(false)}
				/>
			) : null}

			{collectionDraft ? (
				<CreateCollectionDialog
					teamSlug={teamSlug}
					draft={collectionDraft}
					onClose={() => setCollectionDraft(null)}
				/>
			) : null}

			{pendingUpload ? (
				<UploadDialog
					files={pendingUpload.files}
					folderId={pendingUpload.target.id}
					folderName={pendingUpload.target.name}
					defaultKind={tab === "raw" ? "raw" : "cut"}
					cuts={pendingUpload.target.id === project.id ? allCuts : []}
					onClose={() => setPendingUpload(null)}
					onConfirm={(requests: UploadDialogRequest[]) => {
						for (const request of requests) queue.enqueue({ ...request, teamSlug });
						const intoHere = pendingUpload.target.id === project.id;
						setPendingUpload(null);
						/* Keep what was just uploaded in view. */
						if (intoHere && tab !== "all" && requests.length) {
							const tabs = requests.map(({ file, kind }) =>
								photoType(file) ? "photos" : kind === "raw" ? "raw" : "cuts",
							);
							const target = tabs.every((value) => value === tabs[0]) ? tabs[0] : "all";
							if (target && target !== tab) onTabChange(target);
						}
					}}
				/>
			) : null}

			{folderDialog?.kind === "create" ? (
				<CreateFolderDialog
					parentId={project.id}
					open
					onOpenChange={(open) => {
						if (!open) setFolderDialog(null);
					}}
				/>
			) : null}
			{folderDialog?.kind === "rename" ? (
				<RenameFolderDialog project={folderDialog.project} onClose={() => setFolderDialog(null)} />
			) : null}
			{folderDialog?.kind === "delete" ? (
				<DeleteFolderDialog
					project={folderDialog.project}
					onClose={() => setFolderDialog(null)}
					onDeleted={
						folderDialog.isCurrent
							? () =>
									parent
										? void navigate({
												to: "/t/$teamSlug/p/$projectId",
												params: { teamSlug, projectId: parent.id },
											})
										: void navigate({ to: "/t/$teamSlug", params: { teamSlug } })
							: undefined
					}
				/>
			) : null}

			{moveSubject ? (
				<MoveDialog
					subject={moveSubject}
					teamName={teamName}
					startTrail={
						moveSubject.kind === "folder" && moveSubject.folderId === project.id
							? crumbs
							: [...crumbs, { id: project.id, name: project.name }]
					}
					pending={false}
					onClose={() => setMoveSubject(null)}
					onMove={(targetId, targetName) => {
						const subject = moveSubject;
						setMoveSubject(null);
						if (subject.kind === "videos") {
							if (targetId) moveVideos(subject.videoIds, targetId, targetName);
							return;
						}
						const folder =
							subject.folderId === project.id
								? project
								: children.find((child) => child.id === subject.folderId);
						if (folder) moveFolder(folder, targetId, targetName);
					}}
				/>
			) : null}

			<ConfirmDialog
				open={deleting !== null}
				onOpenChange={(open) => {
					if (!open) setDeleting(null);
				}}
				title={
					deleteCount === 1
						? `Delete “${deleting?.[0] ? name(deleting[0]) : ""}”?`
						: `Delete ${deleteCount} videos?`
				}
				description={
					deleting?.some((video) => video.versionNumber > 1)
						? "Restore the files and comments from Recently deleted for 30 days. Earlier versions stay."
						: "You can restore the files and comments from Recently deleted for 30 days."
				}
				confirmLabel={deleteCount === 1 ? "Delete video" : `Delete ${deleteCount} videos`}
				tone="destructive"
				pending={deleteVideos.isPending}
				onConfirm={() => {
					const ids = (deleting ?? []).map((video) => video.id);
					deleteVideos.mutate(ids, {
						onSuccess: (result) => {
							if (result.failed > 0) {
								toast.error(`Couldn’t delete ${result.failed} of ${pluralize(ids.length, "video")}`, {
									description: result.error ? apiErrorText(result.error) : undefined,
								});
							}
						},
						onError: (error) => toastApiError("Couldn’t delete", error),
						onSettled: () => setDeleting(null),
					});
					selection.clear();
				}}
			/>
		</>
	);
}
