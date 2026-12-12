// A local workspace in Kinema Desktop: a folder on this Mac the app watches, its renders and
// raws indexed into the local Kinema. One 52px row per video (still, name
// over version and length, size and date, then where it stands against the
// cloud), newest first; a row opens the local video page. Reveal in Finder
// is the header's key; a broken config or missing files say so above the
// list.
import { Link } from "@tanstack/react-router";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { formatShortDate, pluralize } from "#/components/folders/format.ts";
import {
	FolderOpenIcon,
	HardDrivesIcon,
	VideoCameraIcon,
	WarningCircleIcon,
} from "#/components/icons/icons.tsx";
import { CardBanner } from "#/components/kit/card-list.tsx";
import { SegmentedControl } from "#/components/kit/segmented-control.tsx";
import { localVideoPath } from "#/components/local/local-paths.ts";
import { EmptyPanel } from "#/components/molecules/empty-panel.tsx";
import { LocalStatusGlyph } from "#/components/molecules/local/local-status.tsx";
import { useMediaKeys } from "#/components/molecules/media/media-keys.ts";
import { PageBody } from "#/components/molecules/page-body.tsx";
import { PageHeader } from "#/components/molecules/page-header.tsx";
import { PageToolbar } from "#/components/molecules/page-toolbar.tsx";
import { PageError, PageState } from "#/components/shell/route-states.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import { toastApiError } from "#/lib/api-errors.ts";
import { useRegisterCommands } from "#/lib/commands.ts";
import {
	desktopBridge,
	type LocalWorkspace,
	useLocalFrame,
	useLocalPublishState,
	useLocalVideos,
	useLocalWorkspaces,
} from "#/lib/queries/local.ts";
import { versionLabel } from "#/lib/queries/video.ts";
import { formatShortcut, useShortcuts } from "#/lib/shortcuts.ts";
import { useDocumentTitle } from "#/lib/use-document-title.ts";
import { useMobileViewport } from "#/lib/use-mobile-viewport.ts";
import type { Video } from "#shared/contract.ts";
import { formatDuration } from "#shared/timecode.ts";

type Kind = "all" | "cut" | "raw";

export function revealWorkspace(workspace: LocalWorkspace) {
	const bridge = desktopBridge();
	if (!bridge) return;
	bridge
		.revealInFinder(workspace.root)
		.catch((error: unknown) => toastApiError("Couldn’t show it in Finder", error));
}

export function LocalWorkspacePage({ teamSlug, workspaceId }: { teamSlug: string; workspaceId: string }) {
	const workspaces = useLocalWorkspaces();
	const workspace = workspaces.data?.find((entry) => entry.id === workspaceId);
	useDocumentTitle(workspace?.name ?? "Local");

	if (!desktopBridge()) {
		return (
			<>
				<PageHeader title="Local" />
				<PageBody width="fluid">
					<PageState
						icon={<HardDrivesIcon />}
						title="Only in Kinema Desktop"
						description="Local folders live on a Mac running Kinema Desktop. Open this link there."
					/>
				</PageBody>
			</>
		);
	}
	if (workspaces.isPending || workspaces.error || !workspace) {
		return (
			<>
				<PageHeader title={workspaces.isPending ? undefined : workspace ? undefined : "Folder not open"} />
				<PageBody width="fluid">
					{workspaces.isPending ? (
						<LocalRowsSkeleton />
					) : workspaces.error ? (
						<PageError
							error={workspaces.error}
							retrying={workspaces.isFetching}
							onRetry={() => void workspaces.refetch()}
						/>
					) : (
						<PageState
							icon={<HardDrivesIcon />}
							title="Folder not open"
							description="Kinema Desktop isn’t watching this folder any more. Open it again from the sidebar’s Local +."
						/>
					)}
				</PageBody>
			</>
		);
	}
	return <WorkspaceView key={workspace.id} teamSlug={teamSlug} workspace={workspace} />;
}

function WorkspaceView({ teamSlug, workspace }: { teamSlug: string; workspace: LocalWorkspace }) {
	const isPhone = useMobileViewport();
	const videos = useLocalVideos(workspace);
	const [kind, setKind] = useState<Kind>("all");
	const listRef = useRef<HTMLUListElement>(null);
	const keys = useMediaKeys(listRef, {});
	const reveal = () => revealWorkspace(workspace);

	useShortcuts([
		{ id: "local.reveal", label: "Reveal in Finder", keys: "Mod+Shift+R", group: "Page", run: reveal },
	]);
	useRegisterCommands("This local folder", [
		{
			id: "local.reveal",
			label: "Reveal in Finder",
			icon: <FolderOpenIcon />,
			shortcut: "Mod+Shift+R",
			run: reveal,
		},
	]);

	const all = videos.data ?? [];
	const shown = kind === "all" ? all : all.filter((video) => video.kind === kind);
	const hasRaw = all.some((video) => video.kind === "raw");

	let content: ReactNode;
	if (videos.isPending) content = <LocalRowsSkeleton />;
	else if (videos.error)
		content = (
			<PageError error={videos.error} retrying={videos.isFetching} onRetry={() => void videos.refetch()} />
		);
	else if (all.length === 0)
		content = (
			<EmptyPanel
				icon={<VideoCameraIcon />}
				title={workspace.pendingCount > 0 ? "Indexing this folder" : "No videos here yet"}
				description={
					workspace.pendingCount > 0
						? `${pluralize(workspace.pendingCount, "file")} still being read. They appear as soon as they’re ready.`
						: "Renders and camera files saved under this folder show up here on their own."
				}
			/>
		);
	else
		content = (
			<ul
				ref={listRef}
				data-media-list
				aria-label={`Videos in ${workspace.name}`}
				onKeyDown={keys.onKeyDown}
				onFocus={keys.onFocus}
				className="-mx-3 flex flex-col max-md:mx-0"
			>
				{shown.map((video) => (
					<LocalVideoRow key={video.id} video={video} href={localVideoPath(teamSlug, video.id)} />
				))}
			</ul>
		);

	return (
		<>
			<PageHeader
				crumbs={[{ label: "Local" }]}
				title={workspace.name}
				status={
					<span className="text-mini whitespace-nowrap text-muted-foreground tabular-nums max-md:hidden">
						{pluralize(workspace.videoCount, "video")}
						{workspace.pendingCount > 0 ? ` · ${workspace.pendingCount} indexing` : ""}
					</span>
				}
				actions={
					<KeyTooltip label="Reveal in Finder" shortcut={formatShortcut("Mod+Shift+R")} side="bottom">
						{isPhone ? (
							<Button variant="ghost" size="icon-lg" aria-label="Reveal in Finder" onClick={reveal}>
								<FolderOpenIcon />
							</Button>
						) : (
							<Button variant="secondary" size="sm" onClick={reveal}>
								<FolderOpenIcon />
								Reveal in Finder
							</Button>
						)}
					</KeyTooltip>
				}
			/>
			{hasRaw ? (
				<PageToolbar
					label="Show"
					start={
						<SegmentedControl<Kind>
							aria-label="Show"
							size="sm"
							stretch="mobile"
							value={kind}
							onValueChange={setKind}
							options={[
								{ value: "all", label: "All" },
								{ value: "cut", label: "Cuts" },
								{ value: "raw", label: "Raw" },
							]}
						/>
					}
					end={
						kind === "all" ? null : (
							<span className="text-mini text-muted-foreground tabular-nums">
								{pluralize(shown.length, "video")}
							</span>
						)
					}
				/>
			) : null}
			<PageBody width="fluid">
				{workspace.configError || workspace.missingCount > 0 ? (
					<CardBanner tone="warn" icon={<WarningCircleIcon />} className="rounded-lg border-b-0">
						{workspace.configError
							? `.kinema/workspace.json has a problem: ${workspace.configError}`
							: `${pluralize(workspace.missingCount, "file")} moved or deleted since Kinema last saw ${workspace.missingCount === 1 ? "it" : "them"}. Comments on ${workspace.missingCount === 1 ? "it stay" : "them stay"} here.`}
					</CardBanner>
				) : null}
				{content}
			</PageBody>
		</>
	);
}

const ROW =
	"group/row relative grid h-13 grid-cols-[64px_minmax(0,1fr)_auto_20px] items-center gap-x-3 rounded-md px-3 transition-colors duration-(--duration-fast) ease-out hover:bg-state-hover has-[a:focus-visible]:outline-2 has-[a:focus-visible]:-outline-offset-2 has-[a:focus-visible]:outline-focus-ring max-md:px-0";

/* A still from a quarter of the way in, fetched once the row nears the
   viewport; the camera glyph until then (or when there's none). */
function LocalThumb({ video }: { video: Video }) {
	const [near, setNear] = useState(false);
	const ref = useRef<HTMLSpanElement>(null);
	useEffect(() => {
		const node = ref.current;
		if (!node || near) return;
		if (typeof IntersectionObserver === "undefined") {
			setNear(true);
			return;
		}
		const observer = new IntersectionObserver(
			(entries) => {
				if (entries.some((entry) => entry.isIntersecting)) setNear(true);
			},
			{ rootMargin: "200px" },
		);
		observer.observe(node);
		return () => observer.disconnect();
	}, [near]);
	const ready = video.status === "ready";
	const t = video.thumbnailTimeSeconds ?? Math.min(1, (video.durationSeconds ?? 0) / 4);
	const frame = useLocalFrame(video.id, Math.round(t * 10) / 10, near && ready);
	const [failed, setFailed] = useState(false);
	return (
		<span
			ref={ref}
			className="relative grid aspect-video w-16 place-items-center overflow-clip rounded-sm bg-muted text-faint-foreground outline-1 -outline-offset-1 outline-(--media-outline)"
		>
			<VideoCameraIcon aria-hidden className="size-4" />
			{frame.data && !failed ? (
				<img
					src={frame.data}
					alt=""
					loading="lazy"
					onError={() => setFailed(true)}
					className="absolute inset-0 size-full object-cover"
				/>
			) : null}
		</span>
	);
}

export function LocalVideoRow({ video, href }: { video: Video; href: string }) {
	const publish = useLocalPublishState(video.id);
	const detail = [
		video.kind === "raw" ? "Raw" : versionLabel(video),
		formatDuration(video.durationSeconds),
		video.status === "ready" ? null : video.status === "failed" ? "Can’t read this file" : "Reading…",
	]
		.filter(Boolean)
		.join(" · ");
	return (
		<li data-media-item data-media-id={video.id} className={ROW}>
			<LocalThumb video={video} />
			<span className="flex min-w-0 flex-col gap-0.5">
				<Link
					to={href}
					data-media-focus
					className="truncate text-regular font-medium text-foreground outline-none after:absolute after:inset-0 after:rounded-md"
				>
					{video.title}
				</Link>
				<span className="truncate text-mini text-muted-foreground tabular-nums">{detail}</span>
			</span>
			<time
				dateTime={new Date(video.createdAt).toISOString()}
				className="text-mini text-muted-foreground tabular-nums max-md:hidden"
			>
				{formatShortDate(video.createdAt)}
			</time>
			<span className="grid size-5 place-items-center">
				{publish.kind === "local" ? null : (
					<LocalStatusGlyph
						state={
							publish.kind === "synced"
								? { kind: "synced" }
								: publish.kind === "failed"
									? { kind: "failed" }
									: publish
						}
					/>
				)}
			</span>
		</li>
	);
}

function LocalRowsSkeleton() {
	return (
		<div aria-hidden className="flex flex-col">
			{[0, 1, 2, 3, 4].map((row) => (
				<div key={row} className="grid h-13 grid-cols-[64px_minmax(0,1fr)] items-center gap-x-3">
					<Skeleton className="aspect-video w-16 rounded-sm" />
					<span className="flex flex-col gap-1.5">
						<Skeleton className="h-3.5 w-48" />
						<Skeleton className="h-3 w-24" />
					</span>
				</div>
			))}
		</div>
	);
}
