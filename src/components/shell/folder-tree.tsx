import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import {
	createContext,
	type DragEvent,
	type ReactNode,
	use,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import { toast } from "sonner";
import { isMoveDrag, type MovePayload, readMoveDrag } from "#/components/folders/dnd.ts";
import {
	ArrowClockwiseIcon,
	ArrowLineUpIcon,
	CaretRightIcon,
	DotsThreeIcon,
	FolderIcon,
	FolderOpenIcon,
	PencilSimpleIcon,
	PlusIcon,
	TrashIcon,
} from "#/components/icons/icons.tsx";
import { SidebarSection } from "#/components/molecules/sidebar-section.tsx";
import { Button } from "#/components/ui/button.tsx";
import { armedAtRest, DeferredMount } from "#/components/ui/deferred-mount.tsx";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "#/components/ui/dropdown-menu.tsx";
import { Input } from "#/components/ui/input.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import { toastApiError } from "#/lib/api-errors.ts";
import {
	type FolderLevel as FolderLevelData,
	type FolderPage,
	folderQueryOptions,
	useCreateFolder,
	useFolder,
	useFolders,
	useUpdateFolder,
} from "#/lib/queries/folders.ts";
import { useUpdateVideos } from "#/lib/queries/videos.ts";
import { cn } from "#/lib/utils.ts";
import type { Folder as Project } from "#shared/contract.ts";
import { DeleteFolderDialog, RenameFolderDialog } from "./folder-dialogs.tsx";
import { projectIdFromPath, projectPath, teamPath } from "./paths.ts";
import { SIDEBAR_ACTION, SIDEBAR_GLYPH, SIDEBAR_ROW, SIDEBAR_ROW_ACTIVE } from "./sidebar-chrome.ts";
import { setFolderExpanded, useFolderExpanded } from "./sidebar-state.ts";

/* The sidebar's folder tree: top-level folders, each opening to load its
   children one level at a time. A folder row links to its page; its caret
   opens it in place, and hides once the folder is known to have no
   subfolders. Drag a folder onto another to move it inside, or onto the
   Folders heading to move it to the top level; folder and video cards
   dragged from the page drop on the tree the same way. The open folders
   persist across reloads, and the folder on screen opens its ancestors. */

type TreeDialog = { kind: "rename" | "delete"; project: Project } | null;

type TreeContextValue = {
	teamSlug: string;
	activeProjectId: string | null;
	/* Ids from the root down to the folder on screen, itself included. */
	activePath: readonly string[];
	/* Where the inline New folder field is open: null for the top level,
	   a folder id, or undefined when it's closed. */
	creatingIn: string | null | undefined;
	setCreatingIn: (parentId: string | null | undefined) => void;
	openDialog: (dialog: TreeDialog) => void;
	move: (project: Project, parentId: string | null) => void;
	/* A folder or video card dropped from the page. */
	movePayload: (payload: MovePayload, targetId: string | null, targetPath: readonly string[]) => void;
	onNavigate?: () => void;
};

const TreeContext = createContext<TreeContextValue | null>(null);

function useTree() {
	const context = use(TreeContext);
	if (!context) throw new Error("FolderTree rows render inside FolderTree");
	return context;
}

/* The tree row being dragged and its path from the root. dataTransfer can't
   be read during dragover, so the tree keeps its own copy. */
let dragging: { project: Project; path: readonly string[] } | null = null;

function canMoveFolder(project: Project, targetId: string | null, targetPath: readonly string[]) {
	if (targetId === null) return project.parentId !== null;
	/* Not onto itself, not into its own subtree, not where it already is. */
	return project.id !== targetId && !targetPath.includes(project.id) && project.parentId !== targetId;
}

/* Whether a drag can land here. A tree row is checked in full; a card from
   the page (dnd.ts) only says what it is once dropped, so its type is
   enough here and onDrop checks the rest. */
function acceptsDrag(event: DragEvent, targetId: string | null, targetPath: readonly string[]) {
	if (dragging) return canMoveFolder(dragging.project, targetId, targetPath);
	return isMoveDrag(event);
}

/* A folder the page knows by id: from any cached level or folder page. */
function findCachedFolder(queryClient: QueryClient, folderId: string) {
	for (const [, data] of queryClient.getQueriesData<FolderLevelData>({ queryKey: ["folders"] })) {
		const found = data?.data.find((project) => project.id === folderId);
		if (found) return found;
	}
	for (const [, data] of queryClient.getQueriesData<FolderPage>({ queryKey: ["folder"] })) {
		if (data?.folder.id === folderId) return data.folder;
		const found = data?.children.find((project) => project.id === folderId);
		if (found) return found;
	}
	return null;
}

/* The folder glyph in an open/close key: stacked under the caret, and
   hidden while the caret shows. */
const FOLDER_AT_REST =
	"col-start-1 row-start-1 group-hover/row:opacity-0 group-focus-visible/caret:opacity-0";

/* The indent for a row at `depth`, on the 4px scale. */
function indent(depth: number) {
	return { paddingInlineStart: `calc(var(--spacing) * ${2.25 + depth * 3.5})` };
}

function useDropTarget(targetId: string | null, targetPath: readonly string[], onEnterClosed?: () => void) {
	const { move, movePayload } = useTree();
	const [over, setOver] = useState(false);
	const openTimer = useRef<number | undefined>(undefined);
	const clear = () => {
		setOver(false);
		window.clearTimeout(openTimer.current);
	};
	useEffect(() => () => window.clearTimeout(openTimer.current), []);
	return {
		over,
		handlers: {
			onDragEnter: (event: DragEvent) => {
				if (!acceptsDrag(event, targetId, targetPath)) return;
				event.preventDefault();
				setOver(true);
				/* Hovering a closed folder opens it, so a deep move can be
				   done in one drag. */
				if (onEnterClosed) {
					window.clearTimeout(openTimer.current);
					openTimer.current = window.setTimeout(onEnterClosed, 600);
				}
			},
			onDragOver: (event: DragEvent) => {
				if (!acceptsDrag(event, targetId, targetPath)) return;
				event.preventDefault();
				event.dataTransfer.dropEffect = "move";
			},
			onDragLeave: (event: DragEvent) => {
				const next = event.relatedTarget;
				if (next instanceof Node && event.currentTarget.contains(next)) return;
				clear();
			},
			onDrop: (event: DragEvent) => {
				clear();
				if (!acceptsDrag(event, targetId, targetPath)) return;
				event.preventDefault();
				if (dragging) {
					move(dragging.project, targetId);
					dragging = null;
					return;
				}
				const payload = readMoveDrag(event);
				if (payload) movePayload(payload, targetId, targetPath);
			},
		},
	};
}

export function FolderTree({
	teamSlug,
	canEdit,
	onNavigate,
}: {
	teamSlug: string;
	/* Viewers browse; members and admins create, rename, move and delete. */
	canEdit: boolean;
	/* The phone sheet closes when a row is followed. */
	onNavigate?: () => void;
}) {
	const pathname = useLocation({ select: (location) => location.pathname });
	const activeProjectId = projectIdFromPath(pathname);
	const active = useFolder(activeProjectId);
	const activePath = activeProjectId
		? [...(active.data?.path.map((crumb) => crumb.id) ?? []), activeProjectId].filter(
				(id, index, ids) => ids.indexOf(id) === index,
			)
		: [];
	const ancestorKey = activePath.slice(0, -1).join("/");
	/* Open the way down to the folder on screen. */
	useEffect(() => {
		if (ancestorKey) setFolderExpanded(ancestorKey.split("/"), true);
	}, [ancestorKey]);

	const [creatingIn, setCreatingIn] = useState<string | null | undefined>(undefined);
	const [dialog, openDialog] = useState<TreeDialog>(null);
	const update = useUpdateFolder();
	/* Video cards are dragged from the folder on screen. */
	const updateVideos = useUpdateVideos(activeProjectId ?? "");
	const queryClient = useQueryClient();
	const navigate = useNavigate();

	const move = (project: Project, parentId: string | null) => {
		if (parentId !== null) setFolderExpanded([parentId], true);
		update.mutate(
			{ folder: project, parentId },
			{ onError: (error) => toastApiError(`Couldn’t move “${project.name}”`, error) },
		);
	};

	const movePayload = (payload: MovePayload, targetId: string | null, targetPath: readonly string[]) => {
		if (payload.kind === "folder") {
			const folder = findCachedFolder(queryClient, payload.folderId);
			if (folder && canMoveFolder(folder, targetId, targetPath)) move(folder, targetId);
			return;
		}
		/* Videos live in a folder, so the top level takes none; nor does the
		   folder they're already in. */
		if (targetId === null) {
			toast.error("Videos go in a folder", { description: "Drop them on a folder instead." });
			return;
		}
		if (!activeProjectId || targetId === activeProjectId) return;
		const target = findCachedFolder(queryClient, targetId);
		const count = payload.videoIds.length;
		const what = count === 1 ? "1 video" : `${count} videos`;
		setFolderExpanded([targetId], true);
		updateVideos.mutate(
			{ videoIds: payload.videoIds, patch: { folderId: targetId } },
			{
				onSuccess: () => toast.success(target ? `Moved ${what} to “${target.name}”` : `Moved ${what}`),
				onError: (error) => toastApiError(`Couldn’t move ${what}`, error),
			},
		);
	};

	return (
		<TreeContext
			value={{
				teamSlug,
				activeProjectId,
				activePath,
				creatingIn: canEdit ? creatingIn : undefined,
				setCreatingIn,
				openDialog: canEdit ? openDialog : () => {},
				move,
				movePayload,
				onNavigate,
			}}
		>
			<nav aria-label="Folders" className="flex min-w-0 flex-col">
				<FoldersSection canEdit={canEdit}>
					<FolderLevel parentId={null} depth={0} path={[]} canEdit={canEdit} />
				</FoldersSection>
			</nav>
			{dialog?.kind === "rename" ? (
				<RenameFolderDialog project={dialog.project} onClose={() => openDialog(null)} />
			) : null}
			{dialog?.kind === "delete" ? (
				<DeleteFolderDialog
					project={dialog.project}
					onClose={() => openDialog(null)}
					onDeleted={() => {
						if (activePath.includes(dialog.project.id)) {
							void navigate({
								to: dialog.project.parentId
									? projectPath(teamSlug, dialog.project.parentId)
									: teamPath(teamSlug),
							});
						}
					}}
				/>
			) : null}
		</TreeContext>
	);
}

/* The Folders section: its heading is also the drop target that moves a
   folder to the top level, and + makes a top-level folder. */
function FoldersSection({ canEdit, children }: { canEdit: boolean; children: ReactNode }) {
	const { setCreatingIn } = useTree();
	const { over, handlers } = useDropTarget(null, []);
	return (
		<SidebarSection
			id="folders"
			title={over ? "Move to top level" : "Folders"}
			add={canEdit ? { label: "New folder", onClick: () => setCreatingIn(null) } : undefined}
			headingProps={{
				...handlers,
				className: cn("rounded-control-sm", over && "bg-state-hover text-foreground"),
			}}
		>
			{children}
		</SidebarSection>
	);
}

function FolderLevel({
	parentId,
	depth,
	path,
	canEdit,
}: {
	parentId: string | null;
	depth: number;
	path: readonly string[];
	canEdit: boolean;
}) {
	const { creatingIn } = useTree();
	const { data, isPending, isError, refetch, isRefetching } = useFolders(parentId);
	const creating = creatingIn === parentId;

	let body: ReactNode;
	if (isPending) {
		body = (
			<li key="loading" aria-hidden="true" className="flex flex-col gap-1 py-1" style={indent(depth)}>
				<Skeleton className="h-4 w-3/4 rounded-sm" />
				<Skeleton className="h-4 w-1/2 rounded-sm" />
			</li>
		);
	} else if (isError) {
		body = (
			<li
				key="error"
				className={cn(SIDEBAR_ROW, "text-muted-foreground hover:bg-transparent")}
				style={indent(depth)}
			>
				<span className="min-w-0 flex-1 truncate">Couldn’t load folders</span>
				<KeyTooltip label="Try again">
					<Button
						variant="ghost"
						size="icon"
						aria-label="Try again"
						disabled={isRefetching}
						className={SIDEBAR_ACTION}
						onClick={() => void refetch()}
					>
						<ArrowClockwiseIcon />
					</Button>
				</KeyTooltip>
			</li>
		);
	} else if (data.data.length === 0 && !creating) {
		/* An empty folder says so by losing its caret (FolderNode). */
		if (parentId !== null) return null;
		body = (
			<li className="flex h-8 items-center text-mini text-faint-foreground" style={indent(depth)}>
				{canEdit ? "No folders yet. Add one with +." : "No folders yet."}
			</li>
		);
	} else {
		body = data.data.map((project) => (
			<FolderNode key={project.id} project={project} depth={depth} path={path} canEdit={canEdit} />
		));
	}

	return (
		<ul className="flex min-w-0 flex-col gap-px">
			{body}
			{creating ? <NewFolderRow parentId={parentId} depth={depth} /> : null}
		</ul>
	);
}

function FolderNode({
	project,
	depth,
	path,
	canEdit,
}: {
	project: Project;
	depth: number;
	path: readonly string[];
	canEdit: boolean;
}) {
	const { teamSlug, activeProjectId, creatingIn, setCreatingIn, openDialog, move, onNavigate } = useTree();
	const expanded = useFolderExpanded(project.id);
	/* Its subfolders, once anything has loaded them: the open level below
	   (which fetches), or the folder's own page. Watching the cache only,
	   so a closed folder costs no request. */
	const level = useFolders(project.id, { enabled: false });
	const page = useQuery({ ...folderQueryOptions(project.id), enabled: false });
	const childCount = level.data?.data.length ?? page.data?.children.length;
	const hasChildren = childCount !== 0;
	const showLevel = expanded && (hasChildren || creatingIn === project.id);
	const ownPath = [...path, project.id];
	const { over, handlers } = useDropTarget(project.id, ownPath, () => setFolderExpanded([project.id], true));
	const active = activeProjectId === project.id;
	const [menuOpen, setMenuOpen] = useState(false);
	/* The row's tooltip and menu mount once the pointer or focus first
	   enters it (ui/deferred-mount.tsx): a deep tree costs plain buttons. */
	const [armed, setArmed] = useState(armedAtRest);
	const arm = canEdit ? () => setArmed(true) : undefined;
	const newSubfolder = () => {
		setFolderExpanded([project.id], true);
		setCreatingIn(project.id);
	};
	const plusProps = {
		variant: "ghost",
		size: "icon",
		"data-press": "none",
		"aria-label": `New folder in ${project.name}`,
		className: SIDEBAR_ACTION,
		onClick: newSubfolder,
	} as const;
	const moreProps = {
		variant: "ghost",
		size: "icon",
		"aria-label": `More for ${project.name}`,
		className: SIDEBAR_ACTION,
	} as const;

	return (
		<li className="flex min-w-0 flex-col gap-px">
			{/* biome-ignore lint/a11y/noStaticElementInteractions: a pointer drag-and-drop source and target; the row's link, caret and menu (Move to top level) are the keyboard controls */}
			<div
				{...(canEdit ? handlers : {})}
				onPointerEnter={arm}
				onFocus={arm}
				draggable={canEdit}
				onDragStart={(event) => {
					dragging = { project, path: ownPath };
					event.dataTransfer.effectAllowed = "move";
					event.dataTransfer.setData("text/plain", project.name);
				}}
				onDragEnd={() => {
					dragging = null;
				}}
				className={cn(
					SIDEBAR_ROW,
					"group/row pr-0.5",
					/* The link fills the row; its focus ring is the row's. */
					"has-[>a:focus-visible]:outline-2 has-[>a:focus-visible]:-outline-offset-2 has-[>a:focus-visible]:outline-focus-ring",
					active && SIDEBAR_ROW_ACTIVE,
					over && "bg-state-selected text-foreground inset-ring inset-ring-focus-ring",
				)}
				style={indent(depth)}
			>
				{/* The leading slot, in line with Home and Settings above. A
				    folder with subfolders makes its glyph the open/close key:
				    open or closed folder at rest, the caret on hover or focus. */}
				{hasChildren ? (
					<Button
						variant="ghost"
						size={null}
						data-press="none"
						aria-label={expanded ? `Close ${project.name}` : `Open ${project.name}`}
						aria-expanded={expanded}
						className={cn(
							SIDEBAR_GLYPH,
							"group/caret relative z-10 grid rounded-xs after:absolute after:-inset-1",
						)}
						onClick={() => setFolderExpanded([project.id], !expanded)}
					>
						{expanded ? (
							<FolderOpenIcon className={cn(SIDEBAR_GLYPH, FOLDER_AT_REST)} />
						) : (
							<FolderIcon className={cn(SIDEBAR_GLYPH, FOLDER_AT_REST)} />
						)}
						<CaretRightIcon
							className={cn(
								SIDEBAR_GLYPH,
								"col-start-1 row-start-1 text-muted-foreground opacity-0 transition-transform duration-(--duration-fast) ease-out group-hover/row:opacity-100 group-focus-visible/caret:opacity-100 motion-reduce:transition-none",
								expanded && "rotate-90",
							)}
						/>
					</Button>
				) : (
					<FolderIcon className={SIDEBAR_GLYPH} />
				)}
				<Link
					to={projectPath(teamSlug, project.id)}
					aria-current={active ? "page" : undefined}
					draggable={false}
					onClick={onNavigate}
					className="flex min-w-0 flex-1 items-center outline-none after:absolute after:inset-0 after:rounded-control-sm"
				>
					<span className="min-w-0 truncate">{project.name}</span>
				</Link>
				{canEdit ? (
					<div
						className={cn(
							"relative z-10 flex shrink-0 items-center opacity-0 group-hover/row:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100",
							menuOpen && "opacity-100",
						)}
					>
						<DeferredMount
							armed={armed}
							onArm={() => setArmed(true)}
							plain={
								<Button {...plusProps}>
									<PlusIcon />
								</Button>
							}
						>
							<KeyTooltip label="New subfolder">
								<Button {...plusProps}>
									<PlusIcon />
								</Button>
							</KeyTooltip>
						</DeferredMount>
						<DeferredMount
							armed={armed}
							onArm={() => setArmed(true)}
							plain={
								<Button {...moreProps} aria-haspopup="menu" data-menu-trigger="" data-press="none">
									<DotsThreeIcon />
								</Button>
							}
						>
							<DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
								<DropdownMenuTrigger render={<Button {...moreProps} />}>
									<DotsThreeIcon />
								</DropdownMenuTrigger>
								<DropdownMenuContent align="start">
									<DropdownMenuItem onClick={newSubfolder}>
										<PlusIcon />
										New subfolder
									</DropdownMenuItem>
									<DropdownMenuItem onClick={() => openDialog({ kind: "rename", project })}>
										<PencilSimpleIcon />
										Rename
									</DropdownMenuItem>
									{project.parentId !== null ? (
										<DropdownMenuItem onClick={() => move(project, null)}>
											<ArrowLineUpIcon />
											Move to top level
										</DropdownMenuItem>
									) : null}
									<DropdownMenuSeparator />
									<DropdownMenuItem
										variant="destructive"
										onClick={() => openDialog({ kind: "delete", project })}
									>
										<TrashIcon />
										Delete
									</DropdownMenuItem>
								</DropdownMenuContent>
							</DropdownMenu>
						</DeferredMount>
					</div>
				) : null}
			</div>
			{showLevel ? (
				<FolderLevel parentId={project.id} depth={depth + 1} path={ownPath} canEdit={canEdit} />
			) : null}
		</li>
	);
}

/* The inline New folder field: Enter creates, Escape (or leaving it
   empty) cancels. */
function NewFolderRow({ parentId, depth }: { parentId: string | null; depth: number }) {
	const { setCreatingIn } = useTree();
	const create = useCreateFolder();
	const [name, setName] = useState("");
	const inputRef = useRef<HTMLInputElement>(null);
	const done = useRef(false);
	const inputId = useId();
	useEffect(() => inputRef.current?.focus(), []);

	const submit = () => {
		if (done.current) return;
		const trimmed = name.trim();
		if (!trimmed) {
			setCreatingIn(undefined);
			return;
		}
		done.current = true;
		create.mutate(
			{ name: trimmed, parentId },
			{
				onSuccess: () => {
					done.current = true;
					setCreatingIn(undefined);
				},
				onError: (error) => {
					done.current = false;
					toastApiError("Couldn’t create the folder", error);
				},
			},
		);
	};

	return (
		<li>
			<label
				htmlFor={inputId}
				className={cn(SIDEBAR_ROW, "cursor-text bg-state-hover")}
				style={indent(depth)}
			>
				<FolderIcon className={SIDEBAR_GLYPH} />
				<Input
					ref={inputRef}
					id={inputId}
					variant="inline"
					aria-label="New folder name"
					placeholder="Folder name"
					autoComplete="off"
					maxLength={120}
					value={name}
					disabled={create.isPending}
					onChange={(event) => setName(event.target.value)}
					onKeyDown={(event) => {
						if (event.key === "Enter") {
							event.preventDefault();
							submit();
						}
						if (event.key === "Escape") {
							event.preventDefault();
							done.current = true;
							setCreatingIn(undefined);
						}
					}}
					onBlur={submit}
					className="text-regular text-foreground placeholder:text-muted-foreground"
				/>
			</label>
		</li>
	);
}
