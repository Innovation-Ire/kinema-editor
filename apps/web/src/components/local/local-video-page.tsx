// A local video in Kinema Desktop: the file on this Mac played by a plain <video> (Mux
// Player can't load local streams; the bridge hands back the file itself or
// an HLS review copy), its comments in the local Kinema beside it, and the
// way out to the cloud: Publish to Kinema, the page's one primary.
//
// The comments are the video page's molecules (Composer, CommentThreadRow)
// on a plain player store fed from the <video> element's events, so the
// composer's anchor follows the playhead here too.
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
	CloudIcon,
	FolderIcon,
	FolderOpenIcon,
	HardDrivesIcon,
	StackIcon,
	UploadIcon,
	VideoCameraIcon,
} from "#/components/icons/icons.tsx";
import { SheetDialog, SheetDialogField } from "#/components/kit/sheet-dialog.tsx";
import { localVideoPath, localWorkspacePath } from "#/components/local/local-paths.ts";
import { LocalStatusGlyph, type LocalSyncState } from "#/components/molecules/local/local-status.tsx";
import { PageBody } from "#/components/molecules/page-body.tsx";
import { PageHeader } from "#/components/molecules/page-header.tsx";
import {
	createPlayerStore,
	type PlayerSnapshot,
	type PlayerStore,
} from "#/components/molecules/player/player-store.ts";
import { type CommentActions, CommentThreadRow } from "#/components/molecules/review/comment-row.tsx";
import { Composer, type ComposerFocusRequest } from "#/components/molecules/review/composer.tsx";
import { videoPath } from "#/components/shell/paths.ts";
import { PageError, PageState } from "#/components/shell/route-states.tsx";
import { Button } from "#/components/ui/button.tsx";
import {
	CommandEmpty,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandList,
	PickerCommand,
} from "#/components/ui/command.tsx";
import { Input } from "#/components/ui/input.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { ToggleGroup, ToggleGroupItem } from "#/components/ui/toggle-group.tsx";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import { buildThreads, type CommentPermissions } from "#/components/video/threads.ts";
import { ApiRequestError, fetchAll, queryString } from "#/lib/api.ts";
import { toastApiError } from "#/lib/api-errors.ts";
import { useRegisterCommands } from "#/lib/commands.ts";
import {
	desktopBridge,
	type LocalFile,
	type LocalPublishState,
	type PublishOptions,
	publishErrorMessage,
	useCreateLocalComment,
	useDeleteLocalComment,
	useLocalComments,
	useLocalPublishState,
	useLocalVideo,
	useLocalWorkspaces,
	usePublishLocal,
	useUpdateLocalComment,
} from "#/lib/queries/local.ts";
import { versionLabel } from "#/lib/queries/video.ts";
import { useWhoAmI } from "#/lib/queries/whoami.ts";
import { formatShortcut, useShortcuts } from "#/lib/shortcuts.ts";
import { useDocumentTitle } from "#/lib/use-document-title.ts";
import { useMobileViewport } from "#/lib/use-mobile-viewport.ts";
import type { FolderExpanded, Video, VideoExpanded } from "#shared/contract.ts";
import { formatDuration } from "#shared/timecode.ts";

function syncState(publish: LocalPublishState): LocalSyncState {
	switch (publish.kind) {
		case "synced":
			return { kind: "synced" };
		case "failed":
			return { kind: "failed" };
		default:
			return publish;
	}
}

function reveal(file: LocalFile) {
	desktopBridge()
		?.revealInFinder({ workspaceId: file.workspaceId, path: file.relPath })
		.catch((error: unknown) => toastApiError("Couldn’t show it in Finder", error));
}

export function LocalVideoPage({
	teamSlug,
	videoId,
	t,
}: {
	teamSlug: string;
	videoId: string;
	t: number | null;
}) {
	const local = useLocalVideo(videoId);
	useDocumentTitle(local.data?.video.title ?? "Local video");
	if (!desktopBridge()) {
		return (
			<>
				<PageHeader title="Local video" />
				<PageBody width="fluid">
					<PageState
						icon={<HardDrivesIcon />}
						title="Only in Kinema Desktop"
						description="This video lives on a Mac running Kinema Desktop. Open the link there."
					/>
				</PageBody>
			</>
		);
	}
	if (local.data) return <LocalVideoView teamSlug={teamSlug} page={local.data} t={t} />;
	const notFound = local.error instanceof ApiRequestError && local.error.status === 404;
	return (
		<>
			<PageHeader title={local.isPending ? undefined : notFound ? "Video not found" : "Local video"} />
			<PageBody width="fluid">
				{local.isPending ? (
					<Skeleton className="aspect-video w-full max-w-240 rounded-lg" />
				) : notFound ? (
					<PageState
						icon={<VideoCameraIcon />}
						title="Video not found"
						description="The local Kinema has no video with this id. Its folder may have been closed."
					/>
				) : (
					<PageError error={local.error} retrying={local.isFetching} onRetry={() => void local.refetch()} />
				)}
			</PageBody>
		</>
	);
}

function LocalVideoView({
	teamSlug,
	page,
	t,
}: {
	teamSlug: string;
	page: { video: Video; file: LocalFile | null; playback: { url: string; mode: "direct" | "hls" } | null };
	t: number | null;
}) {
	const { video, file, playback } = page;
	const navigate = useNavigate();
	const isPhone = useMobileViewport();
	const workspaces = useLocalWorkspaces();
	const workspace = workspaces.data?.find((entry) => entry.id === file?.workspaceId);
	const publish = useLocalPublishState(video.id);
	const publishLocal = usePublishLocal();
	const [publishing, setPublishing] = useState(false);
	const videoRef = useRef<HTMLVideoElement>(null);
	/* A plain player store, fed from the element's events: the composer's anchor reads it. */
	const [store] = useState(() => createPlayerStore({ currentTime: t ?? 0 }));
	const frameRate = video.frameRate ?? null;

	/* ?t= (a link, or the presenter) seeks, now or once the file loads. */
	useEffect(() => {
		const element = videoRef.current;
		if (!element || t === null) return;
		if (element.readyState >= 1) element.currentTime = t;
		else element.addEventListener("loadedmetadata", () => (element.currentTime = t), { once: true });
	}, [t]);

	const seek = useCallback(
		(seconds: number) => {
			const element = videoRef.current;
			if (!element) return;
			element.pause();
			element.currentTime = seconds;
			store.set({ currentTime: element.currentTime });
		},
		[store],
	);
	const [focusRequest, setFocusRequest] = useState<ComposerFocusRequest | null>(null);
	const openPublish = () => setPublishing(true);
	const canPublish = file !== null && !file.missing && publish.kind !== "uploading";

	useShortcuts([
		{
			id: "local.comment",
			label: "Comment at this frame",
			keys: "C",
			group: "Comments",
			run: () => {
				videoRef.current?.pause();
				setFocusRequest({ seconds: store.get().currentTime, nonce: Date.now() });
			},
		},
		{
			id: "local.publish",
			label: "Publish to Kinema",
			keys: "Mod+Shift+P",
			group: "Page",
			enabled: canPublish,
			run: openPublish,
		},
		{
			id: "local.reveal",
			label: "Reveal in Finder",
			keys: "Mod+Shift+R",
			group: "Page",
			enabled: file !== null,
			run: () => file && reveal(file),
		},
	]);
	useRegisterCommands("This local video", [
		{
			id: "local.publish",
			label: "Publish to Kinema…",
			icon: <UploadIcon />,
			shortcut: "Mod+Shift+P",
			disabled: !canPublish,
			run: openPublish,
		},
		{
			id: "local.reveal",
			label: "Reveal in Finder",
			icon: <FolderOpenIcon />,
			shortcut: "Mod+Shift+R",
			disabled: file === null,
			run: () => file && reveal(file),
		},
	]);

	const detail = [
		video.kind === "raw" ? "Raw" : versionLabel(video),
		formatDuration(video.durationSeconds),
		file?.relPath,
	]
		.filter(Boolean)
		.join(" · ");

	let stage: ReactNode;
	if (file?.missing) {
		stage = (
			<StageMessage icon={<VideoCameraIcon />} title="File missing">
				It moved or was deleted since Kinema last saw it. Comments stay here.
			</StageMessage>
		);
	} else if (!playback) {
		stage = (
			<StageMessage
				icon={<VideoCameraIcon />}
				title={video.status === "failed" ? "Can’t play this file" : "Preparing"}
			>
				{video.status === "failed"
					? (video.errorMessage ?? "Kinema couldn’t read this file.")
					: "Kinema is reading this file. It plays here once it’s ready."}
			</StageMessage>
		);
	} else {
		stage = (
			// biome-ignore lint/a11y/useMediaCaption: a local render under review has no caption track
			<video
				ref={videoRef}
				src={playback.url}
				controls
				playsInline
				preload="metadata"
				onLoadedMetadata={(event) => store.set({ ...readVideo(event.currentTarget), ready: true })}
				onDurationChange={(event) => store.set(readVideo(event.currentTarget))}
				onTimeUpdate={(event) => store.set(readVideo(event.currentTarget))}
				onSeeking={(event) => store.set(readVideo(event.currentTarget))}
				onSeeked={(event) => store.set(readVideo(event.currentTarget))}
				onPlay={(event) => store.set({ ...readVideo(event.currentTarget), started: true })}
				onPause={(event) => store.set(readVideo(event.currentTarget))}
				onEnded={(event) => store.set(readVideo(event.currentTarget))}
				onVolumeChange={(event) => store.set(readVideo(event.currentTarget))}
				onRateChange={(event) => store.set(readVideo(event.currentTarget))}
				className="size-full bg-black object-contain"
			/>
		);
	}

	return (
		<>
			<PageHeader
				crumbs={[
					{ label: "Local" },
					...(workspace ? [{ label: workspace.name, to: localWorkspacePath(teamSlug, workspace.id) }] : []),
				]}
				title={video.title}
				status={
					publish.kind === "local" ? (
						<span className="text-mini whitespace-nowrap text-muted-foreground max-md:hidden">
							Local only
						</span>
					) : (
						<LocalStatusGlyph state={syncState(publish)} look="chip" />
					)
				}
				actions={
					publish.kind === "synced" ? (
						<Button
							variant="secondary"
							size={isPhone ? "icon-lg" : "sm"}
							aria-label={isPhone ? "Open in Kinema" : undefined}
							render={<Link to={videoPath(teamSlug, publish.cloudVideoId)} />}
						>
							<CloudIcon />
							{isPhone ? null : "Open in Kinema"}
						</Button>
					) : (
						<KeyTooltip label="Publish to Kinema" shortcut={formatShortcut("Mod+Shift+P")} side="bottom">
							{isPhone ? (
								<Button
									variant="ghost"
									size="icon-lg"
									aria-label="Publish to Kinema"
									disabled={!canPublish}
									onClick={openPublish}
								>
									<UploadIcon />
								</Button>
							) : (
								<Button variant="primary" size="sm" disabled={!canPublish} onClick={openPublish}>
									<UploadIcon />
									{publish.kind === "uploading" ? "Publishing…" : "Publish to Kinema"}
								</Button>
							)}
						</KeyTooltip>
					)
				}
				menuLabel="More for this video"
				menu={
					file
						? [
								{
									label: "Reveal in Finder",
									icon: <FolderOpenIcon />,
									shortcut: "Mod+Shift+R",
									onSelect: () => reveal(file),
								},
							]
						: undefined
				}
			/>
			<PageBody width="fluid">
				<div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_340px] lg:items-start">
					<div className="flex min-w-0 flex-col gap-3">
						<div className="aspect-video w-full overflow-clip rounded-lg bg-black">{stage}</div>
						<p className="truncate text-mini text-muted-foreground tabular-nums" title={file?.absPath}>
							{detail}
						</p>
						{publish.kind === "failed" ? (
							<p role="alert" className="text-small text-(--status-failed-ink)">
								Publishing stopped: {publish.message}
							</p>
						) : null}
					</div>
					<LocalComments
						teamSlug={teamSlug}
						videoId={video.id}
						store={store}
						frameRate={frameRate}
						withHours={(video.durationSeconds ?? 0) >= 3600}
						focusRequest={focusRequest}
						onSeek={seek}
					/>
				</div>
			</PageBody>
			{publishing && file ? (
				<PublishDialog
					video={video}
					file={file}
					onClose={() => setPublishing(false)}
					onPublish={(options) =>
						publishLocal.mutate(
							{ videoId: video.id, options },
							{
								onSuccess: (result) =>
									toast.success(`Published “${video.title}”`, {
										action: {
											label: "Open",
											onClick: () => void navigate({ to: videoPath(teamSlug, result.cloudVideoId) }),
										},
									}),
								onError: (error) =>
									toast.error("Couldn’t publish", { description: publishErrorMessage(error) }),
							},
						)
					}
				/>
			) : null}
		</>
	);
}

function StageMessage({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) {
	return (
		<div className="grid size-full place-items-center p-6 text-center">
			<div className="flex max-w-80 flex-col items-center gap-2 text-muted-foreground [&>svg]:size-6">
				{icon}
				<p className="text-regular font-medium text-foreground">{title}</p>
				<p className="text-small text-pretty">{children}</p>
			</div>
		</div>
	);
}

/* What the element says now, for the store. */
function readVideo(element: HTMLVideoElement): Partial<PlayerSnapshot> {
	return {
		currentTime: element.currentTime,
		duration: Number.isFinite(element.duration) && element.duration > 0 ? element.duration : undefined,
		paused: element.paused,
		muted: element.muted,
		volume: element.volume,
		rate: element.playbackRate,
	};
}

/* Everything in the local Kinema is on this Mac, yours and your agents':
   resolve, edit and delete are open to whoever is at it. */
const LOCAL_PERMISSIONS: CommentPermissions = { canResolve: true, canModify: () => true };

/* The local Kinema's comments on this video, by time: the composer, then
   the threads as the video page draws them (a timecode seeks). */
function LocalComments({
	teamSlug,
	videoId,
	store,
	frameRate,
	withHours,
	focusRequest,
	onSeek,
}: {
	teamSlug: string;
	videoId: string;
	store: PlayerStore;
	frameRate: number | null;
	withHours: boolean;
	focusRequest: ComposerFocusRequest | null;
	onSeek: (seconds: number) => void;
}) {
	const me = useWhoAmI();
	const comments = useLocalComments(videoId);
	const create = useCreateLocalComment(videoId, me.data?.user);
	const update = useUpdateLocalComment(videoId);
	const remove = useDeleteLocalComment(videoId);
	const [selectedId, setSelectedId] = useState<string | null>(null);
	const threads = useMemo(() => buildThreads(comments.data ?? []), [comments.data]);

	const actions = useMemo<CommentActions>(
		() => ({
			seek: onSeek,
			select: setSelectedId,
			copyLink: (comment) => {
				const url = new URL(
					localVideoPath(teamSlug, videoId, comment.timestampSeconds),
					window.location.origin,
				);
				void navigator.clipboard.writeText(url.toString()).then(
					() => toast.success("Link to comment copied"),
					() => toast.error("Couldn’t copy the link"),
				);
			},
			reply: (parent, text) =>
				create.mutate(
					{ text, timestampSeconds: parent.timestampSeconds, parentId: parent.id },
					{ onError: (error) => toastApiError("Couldn’t post your reply", error) },
				),
			edit: (comment, text) =>
				update.mutate(
					{ commentId: comment.id, text },
					{ onError: (error) => toastApiError("Couldn’t save your edit", error) },
				),
			setResolved: (comment, resolved) =>
				update.mutate(
					{ commentId: comment.id, resolved },
					{ onError: (error) => toastApiError("Couldn’t update the comment", error) },
				),
			remove: (comment) =>
				remove.mutate(comment.id, {
					onError: (error) => toastApiError("Couldn’t delete the comment", error),
				}),
		}),
		// The mutation objects change identity every render; their mutate functions don't.
		[onSeek, teamSlug, videoId, create.mutate, update.mutate, remove.mutate],
	);

	let body: ReactNode;
	if (comments.isPending)
		body = (
			<div className="flex flex-col gap-3 px-2 py-2.5">
				{[0, 1, 2].map((row) => (
					<div key={row} className="flex gap-2">
						<Skeleton className="size-5 shrink-0 rounded-full" />
						<div className="flex flex-1 flex-col gap-1.5">
							<Skeleton className="h-3.5 w-1/3 rounded-xs" />
							<Skeleton className="h-3.5 w-full rounded-xs" />
						</div>
					</div>
				))}
			</div>
		);
	else if (comments.error)
		body = (
			<PageError
				error={comments.error}
				retrying={comments.isFetching}
				onRetry={() => void comments.refetch()}
			/>
		);
	else if (threads.length === 0)
		body = (
			<p className="px-2 py-6 text-center text-small text-muted-foreground">
				No comments yet. They stay on this Mac.
			</p>
		);
	else
		body = (
			<div className="flex flex-col gap-0.5">
				{threads.map((thread) => (
					<CommentThreadRow
						key={thread.comment.id}
						thread={thread}
						selected={thread.comment.id === selectedId}
						frameRate={frameRate}
						withHours={withHours}
						permissions={LOCAL_PERMISSIONS}
						actions={actions}
					/>
				))}
			</div>
		);

	return (
		<section aria-label="Comments" className="flex min-w-0 flex-col gap-3">
			<h2 className="text-small font-medium text-muted-foreground">
				Comments{threads.length > 0 ? <span className="ml-1.5 tabular-nums">{threads.length}</span> : null}
			</h2>
			<Composer
				draftKey="new"
				store={store}
				frameRate={frameRate}
				withHours={withHours}
				focusRequest={focusRequest}
				onSeek={onSeek}
				onSubmit={(text, seconds) =>
					create.mutate(
						{ text, timestampSeconds: Math.round(seconds * 1000) / 1000 },
						{ onError: (error) => toastApiError("Couldn’t post the comment", error) },
					)
				}
			/>
			<div className="-mx-2">{body}</div>
		</section>
	);
}

/* Where in the cloud the render goes, and as which variant: a new video in
   a folder, or the next version of a cut already there (its stack's folder).
   Folders and cuts come from the cloud: recent until you type, then matches. */
type PublishAs = "video" | "version";

function PublishDialog({
	video,
	file,
	onClose,
	onPublish,
}: {
	video: Video;
	file: LocalFile;
	onClose: () => void;
	onPublish: (options: PublishOptions) => void;
}) {
	const canVersion = video.kind !== "raw";
	const [as, setAs] = useState<PublishAs>("video");
	const [query, setQuery] = useState("");
	const [folder, setFolder] = useState<FolderExpanded | null>(null);
	const [cutQuery, setCutQuery] = useState("");
	const [base, setBase] = useState<VideoExpanded | null>(null);
	const [variant, setVariant] = useState(file.variant ?? video.variant ?? "");
	const q = query.trim();
	const cq = cutQuery.trim();
	const folders = useQuery({
		queryKey: ["publish-folders", q],
		queryFn: ({ signal }) =>
			fetchAll<FolderExpanded>(`/api/folders${queryString({ q: q || undefined, expand: "path" })}`, {
				signal,
				limit: 50,
			}),
		placeholderData: (previous) => previous,
		staleTime: 30_000,
		enabled: as === "video",
	});
	const cuts = useQuery({
		queryKey: ["publish-cuts", cq],
		queryFn: ({ signal }) =>
			fetchAll<VideoExpanded>(
				`/api/videos${queryString({ kind: "cut", q: cq || undefined, expand: "folder" })}`,
				{
					signal,
					limit: 50,
				},
			),
		placeholderData: (previous) => previous,
		staleTime: 30_000,
		enabled: as === "version",
	});
	const where = (entry: FolderExpanded) =>
		(entry.path ?? [])
			.slice(0, -1)
			.map((crumb) => crumb.name)
			.join(" / ");
	const cutWhere = (entry: VideoExpanded) =>
		(entry.folder?.path ?? []).map((crumb) => crumb.name).join(" / ");
	let confirmLabel = "Publish";
	if (as === "version" && base) confirmLabel = `Publish as a version of ${base.title}`;
	if (as === "video" && folder) confirmLabel = `Publish to ${folder.name}`;

	return (
		<SheetDialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title="Publish to Kinema"
			description={`Uploads ${file.relPath} with your kinema CLI. The local copy and its comments stay here.`}
			confirmLabel={confirmLabel}
			confirmDisabled={as === "version" ? !base : !folder}
			onConfirm={() => {
				const extra = variant.trim() ? { variant: variant.trim() } : {};
				if (as === "version") {
					if (!base) return;
					onClose();
					onPublish({ folderId: base.folderId, versionOf: base.id, ...extra });
					return;
				}
				if (!folder) return;
				onClose();
				onPublish({ folderId: folder.id, ...extra });
			}}
		>
			{canVersion ? (
				<SheetDialogField label="Publish as">
					<ToggleGroup<PublishAs>
						size="md"
						stretch="full"
						aria-label="Publish as"
						value={[as]}
						onValueChange={(next) => {
							const picked = next[0];
							if (picked) setAs(picked);
						}}
					>
						<ToggleGroupItem<PublishAs> value="video">
							<FolderIcon />
							New video
						</ToggleGroupItem>
						<ToggleGroupItem<PublishAs> value="version">
							<StackIcon />
							New version
						</ToggleGroupItem>
					</ToggleGroup>
				</SheetDialogField>
			) : null}
			{as === "version" ? (
				<SheetDialogField label="Version of" hint="It goes on top of that cut’s stack, in its folder.">
					{(id) => (
						<PickerCommand shouldFilter={false} className="-mx-1 rounded-lg" selectedValue={base?.id ?? null}>
							<CommandInput id={id} placeholder="Find a cut…" value={cutQuery} onValueChange={setCutQuery} />
							<CommandList className="max-h-60">
								<CommandEmpty>{cuts.isPending ? "Loading…" : "No cuts match"}</CommandEmpty>
								{cuts.data && cuts.data.length > 0 ? (
									<CommandGroup>
										{cuts.data.map((entry) => (
											<CommandItem
												key={entry.id}
												value={entry.id}
												aria-selected={base?.id === entry.id}
												onSelect={() => setBase(entry)}
											>
												<StackIcon />
												<span className="min-w-0 truncate">{entry.title}</span>
												{cutWhere(entry) ? (
													<span className="min-w-0 flex-1 truncate text-mini text-muted-foreground">
														{cutWhere(entry)}
													</span>
												) : (
													<span className="flex-1" />
												)}
												{base?.id === entry.id ? (
													<span className="text-mini text-muted-foreground">Chosen</span>
												) : null}
											</CommandItem>
										))}
									</CommandGroup>
								) : null}
							</CommandList>
						</PickerCommand>
					)}
				</SheetDialogField>
			) : (
				<SheetDialogField label="Folder">
					{(id) => (
						<PickerCommand
							shouldFilter={false}
							className="-mx-1 rounded-lg"
							selectedValue={folder?.id ?? null}
						>
							<CommandInput id={id} placeholder="Find a folder…" value={query} onValueChange={setQuery} />
							<CommandList className="max-h-60">
								<CommandEmpty>{folders.isPending ? "Loading…" : "No folders match"}</CommandEmpty>
								{folders.data && folders.data.length > 0 ? (
									<CommandGroup>
										{folders.data.map((entry) => (
											<CommandItem
												key={entry.id}
												value={entry.id}
												aria-selected={folder?.id === entry.id}
												onSelect={() => setFolder(entry)}
											>
												<FolderIcon />
												<span className="min-w-0 truncate">{entry.name}</span>
												{where(entry) ? (
													<span className="min-w-0 flex-1 truncate text-mini text-muted-foreground">
														{where(entry)}
													</span>
												) : (
													<span className="flex-1" />
												)}
												{folder?.id === entry.id ? (
													<span className="text-mini text-muted-foreground">Chosen</span>
												) : null}
											</CommandItem>
										))}
									</CommandGroup>
								) : null}
							</CommandList>
						</PickerCommand>
					)}
				</SheetDialogField>
			)}
			{video.kind === "raw" ? null : (
				<SheetDialogField label="Variant" hint="Optional: the look this render is, like “Steel blue”.">
					{(id) => (
						<Input
							id={id}
							value={variant}
							autoComplete="off"
							maxLength={100}
							placeholder="None"
							onChange={(event) => setVariant(event.target.value)}
						/>
					)}
				</SheetDialogField>
			)}
		</SheetDialog>
	);
}
