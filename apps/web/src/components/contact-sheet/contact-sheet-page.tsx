// A video's contact sheet: every detected shot as a tile (in timecode,
// still, people and tags), or a frame every 20 seconds when shots aren't
// what you need (or don't exist). A tile opens the video at that moment.
// The header says where the search index stands and rebuilds it; Print
// lays the sheet out 4 across.
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { toast } from "sonner";
import {
	ArrowClockwiseIcon,
	FileIcon,
	FilmStripIcon,
	PlusIcon,
	TagIcon,
	UserPlusIcon,
	VideoCameraIcon,
} from "#/components/icons/icons.tsx";
import { SegmentedControl } from "#/components/kit/segmented-control.tsx";
import { SheetDialog, SheetDialogField } from "#/components/kit/sheet-dialog.tsx";
import { StatusPill } from "#/components/kit/status.tsx";
import { EmptyPanel } from "#/components/molecules/empty-panel.tsx";
import { type MenuItem, MenuItems } from "#/components/molecules/menu-items.tsx";
import { PageBody } from "#/components/molecules/page-body.tsx";
import { PageHeader } from "#/components/molecules/page-header.tsx";
import { PageToolbar } from "#/components/molecules/page-toolbar.tsx";
import {
	type ShotDensity,
	ShotGrid,
	ShotGridSkeleton,
	ShotTile,
	type ShotTileData,
} from "#/components/molecules/shots/shot-grid.tsx";
import { useViewPreference } from "#/components/molecules/view-controls.tsx";
import { parseTags } from "#/components/selects/select-dialogs.tsx";
import { projectPath, videoPath } from "#/components/shell/paths.ts";
import { PageError, PageState } from "#/components/shell/route-states.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Input } from "#/components/ui/input.tsx";
import { PixelStatusGlyph } from "#/components/ui/pixel-status-glyph.tsx";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import { ApiRequestError, api, queryString } from "#/lib/api.ts";
import { toastApiError } from "#/lib/api-errors.ts";
import { useRegisterCommands } from "#/lib/commands.ts";
import { isIndexing, useMediaIndex, useReindex, useShots, useUpdateShot } from "#/lib/queries/shots-index.ts";
import { useVideo } from "#/lib/queries/video.ts";
import { useCanEdit } from "#/lib/queries/whoami.ts";
import { formatShortcut, useShortcuts } from "#/lib/shortcuts.ts";
import { useDocumentTitle } from "#/lib/use-document-title.ts";
import { useMobileViewport } from "#/lib/use-mobile-viewport.ts";
import type { FramesResponse, Video } from "#shared/contract.ts";
import type { MediaIndex, Shot } from "#shared/operations/media-index.ts";
import { formatFullTimecode } from "#shared/timecode.ts";
import "./contact-sheet.css";

type Sampling = "shots" | "every";
const SAMPLE_EVERY = 20;
const MAX_SAMPLES = 60;

const DENSITIES: readonly ShotDensity[] = ["s", "m", "l"];
const SAMPLINGS: readonly Sampling[] = ["shots", "every"];

/* A frame every 20 s (up to 60 of them) as shot-shaped tiles without tags. */
function useSampledFrames(video: Video | undefined, enabled: boolean) {
	const duration = video?.durationSeconds ?? 0;
	return useQuery({
		queryKey: ["frames-every", video?.id, SAMPLE_EVERY],
		queryFn: async ({ signal }): Promise<ShotTileData[]> => {
			const times: number[] = [];
			for (let t = 0; t < duration - 1 && times.length < MAX_SAMPLES; t += SAMPLE_EVERY) times.push(t);
			if (!video || times.length === 0) return [];
			const { frames } = await api<FramesResponse>(
				`/api/videos/${encodeURIComponent(video.id)}/frames${queryString({ t: times.join(","), width: 640 })}`,
				{ signal },
			);
			return frames.map((frame, index) => ({
				id: `t${times[index] ?? frame.timeSeconds}`,
				start: frame.timeSeconds,
				end: Math.min(duration, (times[index] ?? frame.timeSeconds) + SAMPLE_EVERY),
				thumbnailUrl: frame.url,
				tags: [],
				people: [],
				autoTags: [],
			}));
		},
		enabled: enabled && video?.status === "ready" && duration > 0,
		staleTime: 60 * 60_000,
	});
}

function indexStatus(index: MediaIndex | undefined, shotCount: number): ReactNode {
	if (!index) return null;
	switch (index.status) {
		case "queued":
		case "running":
			return (
				<StatusPill tone="info">
					<PixelStatusGlyph status="working" />
					Indexing
				</StatusPill>
			);
		case "failed":
			return <StatusPill tone="error">Index failed</StatusPill>;
		case "partial":
			return <StatusPill tone="warn">Partly indexed</StatusPill>;
		case "not_indexed":
			return <StatusPill tone="neutral">Not indexed</StatusPill>;
		case "ready":
			return (
				<span className="text-mini whitespace-nowrap text-muted-foreground tabular-nums">
					{shotCount === 1 ? "1 shot" : `${shotCount} shots`}
				</span>
			);
	}
}

type Editing = { shot: Shot; field: "people" | "tags" };

export function ContactSheetPage({ teamSlug, videoId }: { teamSlug: string; videoId: string }) {
	const videoQuery = useVideo(videoId);
	const video = videoQuery.data?.video;
	const folder = videoQuery.data?.folder;
	useDocumentTitle(video ? `Shots · ${video.title}` : "Shots");
	const canEdit = useCanEdit();
	const isPhone = useMobileViewport();
	const shots = useShots(videoId);
	const index = useMediaIndex(videoId);
	const reindex = useReindex();
	const updateShot = useUpdateShot();
	const [density, setDensity] = useViewPreference<ShotDensity>("shots.density", "m", DENSITIES);
	const [sampling, setSampling] = useViewPreference<Sampling>("shots.sampling", "shots", SAMPLINGS);
	const samples = useSampledFrames(video, sampling === "every");
	const [editing, setEditing] = useState<Editing | null>(null);

	const frameRate = video?.frameRate ?? null;
	const shotList = shots.data ?? [];
	const indexing = isIndexing(index.data);

	const rebuild = () =>
		reindex.mutate(videoId, {
			onSuccess: () =>
				toast.success("Rebuilding the index", { description: "Shots appear here as they’re found." }),
			onError: (error) => toastApiError("Couldn’t start indexing", error),
		});
	const print = () => window.print();

	const patchShot = (shot: Shot, patch: { tags?: string[]; people?: string[] }) =>
		updateShot.mutate(
			{ shot, patch },
			{ onError: (error) => toastApiError("Couldn’t update the shot", error) },
		);

	useShortcuts([
		{
			id: "shots.print",
			label: "Print contact sheet",
			keys: "Mod+P",
			group: "Page",
			inFields: true,
			run: (event) => {
				event.preventDefault();
				print();
			},
		},
		{ id: "shots.density.s", label: "Small tiles", keys: "1", group: "Lists", run: () => setDensity("s") },
		{ id: "shots.density.m", label: "Medium tiles", keys: "2", group: "Lists", run: () => setDensity("m") },
		{ id: "shots.density.l", label: "Large tiles", keys: "3", group: "Lists", run: () => setDensity("l") },
	]);
	useRegisterCommands("On this contact sheet", [
		{ id: "shots.print", label: "Print contact sheet", icon: <FileIcon />, shortcut: "Mod+P", run: print },
		{
			id: "shots.reindex",
			label: "Rebuild search index",
			icon: <ArrowClockwiseIcon />,
			disabled: !canEdit || indexing,
			run: rebuild,
		},
		{
			id: "shots.sampling",
			label: sampling === "shots" ? "Show a frame every 20 s" : "Show every shot",
			icon: <FilmStripIcon />,
			run: () => setSampling(sampling === "shots" ? "every" : "shots"),
		},
	]);

	if (videoQuery.error) {
		const notFound =
			videoQuery.error instanceof ApiRequestError &&
			(videoQuery.error.status === 404 || videoQuery.error.status === 403);
		return (
			<>
				<PageHeader title={notFound ? "Video not found" : "Shots"} />
				<PageBody width="fluid">
					{notFound ? (
						<PageState
							icon={<VideoCameraIcon />}
							title="Video not found"
							description="It may have been deleted or moved somewhere you can’t see."
						/>
					) : (
						<PageError
							error={videoQuery.error}
							retrying={videoQuery.isFetching}
							onRetry={() => void videoQuery.refetch()}
						/>
					)}
				</PageBody>
			</>
		);
	}

	const crumbs = [
		...(folder?.path ?? []).map((crumb) => ({ label: crumb.name, to: projectPath(teamSlug, crumb.id) })),
		...(video ? [{ label: video.title, to: videoPath(teamSlug, video.id) }] : []),
	];

	const tileMenu = (shot: Shot): MenuItem[] => [
		{ label: "Tag people…", icon: <UserPlusIcon />, onSelect: () => setEditing({ shot, field: "people" }) },
		{ label: "Edit tags…", icon: <TagIcon />, onSelect: () => setEditing({ shot, field: "tags" }) },
	];
	const href = (start: number) => `${videoPath(teamSlug, videoId)}?t=${Math.round(start * 1000) / 1000}`;

	let content: ReactNode;
	if (sampling === "every") {
		if (samples.isPending) content = <ShotGridSkeleton density={density} />;
		else if (samples.error)
			content = (
				<PageError
					error={samples.error}
					retrying={samples.isFetching}
					onRetry={() => void samples.refetch()}
				/>
			);
		else
			content = (
				<ShotGrid label="Frames every 20 seconds" density={density}>
					{(samples.data ?? []).map((frame) => (
						<ShotTile
							key={frame.id}
							shot={frame}
							timecode={formatFullTimecode(frame.start, frameRate)}
							href={href(frame.start)}
						/>
					))}
				</ShotGrid>
			);
	} else if (shots.isPending || index.isPending) {
		content = <ShotGridSkeleton density={density} />;
	} else if (shots.error) {
		content = (
			<PageError error={shots.error} retrying={shots.isFetching} onRetry={() => void shots.refetch()} />
		);
	} else if (shotList.length > 0) {
		content = (
			<ShotGrid label="Shots" density={density}>
				{shotList.map((shot) => (
					<ShotTile
						key={shot.id}
						shot={shot}
						timecode={formatFullTimecode(shot.start, frameRate)}
						href={href(shot.start)}
						menu={canEdit ? <MenuItems items={tileMenu(shot)} /> : undefined}
						/* Phones edit through the ⋯ menu: a chip's × is too small to tap. */
						onRemovePerson={
							canEdit && !isPhone
								? (name) => patchShot(shot, { people: shot.people.filter((person) => person !== name) })
								: undefined
						}
						onRemoveTag={
							canEdit && !isPhone
								? (tag) => patchShot(shot, { tags: shot.tags.filter((own) => own !== tag) })
								: undefined
						}
					/>
				))}
			</ShotGrid>
		);
	} else if (indexing) {
		content = (
			<EmptyPanel
				icon={<PixelStatusGlyph status="working" size={32} />}
				title="Finding shots"
				description="Kinema is indexing this video. Shots appear here as soon as they’re found."
			/>
		);
	} else if (index.data?.status === "not_indexed" || index.data?.status === "failed") {
		content = (
			<EmptyPanel
				icon={<FilmStripIcon />}
				title={index.data.status === "failed" ? "Indexing failed" : "Not indexed yet"}
				description={
					index.data.status === "failed"
						? (index.data.error ?? "The last index run stopped before it found shots.")
						: "Index this video to find its shots and make it searchable."
				}
				action={
					canEdit && video?.status === "ready" ? (
						<Button variant="secondary" size="sm" disabled={reindex.isPending} onClick={rebuild}>
							<ArrowClockwiseIcon />
							{index.data.status === "failed" ? "Try again" : "Index now"}
						</Button>
					) : undefined
				}
			/>
		);
	} else {
		content = (
			<EmptyPanel
				icon={<FilmStripIcon />}
				title="No shots detected"
				description="This video has no shot boundaries. A frame every 20 seconds still makes a contact sheet."
				action={
					<Button variant="secondary" size="sm" onClick={() => setSampling("every")}>
						Show every 20 s
					</Button>
				}
			/>
		);
	}

	return (
		<>
			<PageHeader
				crumbs={crumbs}
				title="Shots"
				status={indexStatus(index.data, shotList.length)}
				actions={
					<KeyTooltip label="Print" shortcut={formatShortcut("Mod+P")} side="bottom">
						{isPhone ? (
							<Button variant="ghost" size="icon-lg" aria-label="Print" onClick={print}>
								<FileIcon />
							</Button>
						) : (
							<Button variant="secondary" size="sm" onClick={print}>
								<FileIcon />
								Print
							</Button>
						)}
					</KeyTooltip>
				}
				menuLabel="More for this contact sheet"
				menu={
					canEdit
						? [
								{
									label: "Rebuild search index",
									icon: <ArrowClockwiseIcon />,
									disabled: indexing || video?.status !== "ready",
									onSelect: rebuild,
								},
							]
						: undefined
				}
			/>
			<PageToolbar
				label="Contact sheet view"
				start={
					<SegmentedControl<Sampling>
						aria-label="Show"
						size="sm"
						stretch="mobile"
						value={sampling}
						onValueChange={setSampling}
						options={[
							{ value: "shots", label: "Every shot" },
							{ value: "every", label: "Every 20 s" },
						]}
					/>
				}
				end={
					isPhone ? null : (
						<SegmentedControl<ShotDensity>
							aria-label="Tile size"
							size="sm"
							value={density}
							onValueChange={setDensity}
							options={[
								{ value: "s", label: "S" },
								{ value: "m", label: "M" },
								{ value: "l", label: "L" },
							]}
						/>
					)
				}
			/>
			<PageBody width="fluid">
				<div data-contact-sheet className="flex flex-col gap-4">
					<p className="hidden text-small print:block">
						{video?.title} · v{video?.versionNumber} · {new Date().toLocaleDateString()}
					</p>
					{content}
				</div>
			</PageBody>
			{editing ? (
				<ShotTagsDialog
					editing={editing}
					timecode={formatFullTimecode(editing.shot.start, frameRate)}
					pending={updateShot.isPending}
					onClose={() => setEditing(null)}
					onSave={(list) => {
						patchShot(editing.shot, { [editing.field]: list });
						setEditing(null);
					}}
				/>
			) : null}
		</>
	);
}

/* People or tags for one shot, comma separated; replaces the list. */
function ShotTagsDialog({
	editing,
	timecode,
	pending,
	onClose,
	onSave,
}: {
	editing: Editing;
	timecode: string;
	pending: boolean;
	onClose: () => void;
	onSave: (list: string[]) => void;
}) {
	const people = editing.field === "people";
	const [text, setText] = useState((people ? editing.shot.people : editing.shot.tags).join(", "));
	return (
		<SheetDialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title={people ? "Tag people" : "Edit tags"}
			description={`The shot at ${timecode}. ${people ? "Search finds shots by the names you tag." : ""}`.trim()}
			confirmLabel="Save"
			pending={pending}
			submitOnEnter
			onConfirm={() => onSave(parseTags(text))}
		>
			<SheetDialogField
				label={people ? "People" : "Tags"}
				hint={people ? "Separate names with commas." : "Separate tags with commas."}
			>
				{(id) => (
					<Input
						id={id}
						value={text}
						autoFocus
						autoComplete="off"
						placeholder={people ? "Ryan, Ana" : "hero shot, wide"}
						onChange={(event) => setText(event.target.value)}
					/>
				)}
			</SheetDialogField>
			{!people && editing.shot.autoTags.length > 0 ? (
				<p className="flex flex-wrap items-center gap-1 text-mini text-muted-foreground">
					Suggested:
					{editing.shot.autoTags.slice(0, 6).map((tag) => (
						<Button
							key={tag}
							type="button"
							variant="ghost"
							size="xs"
							onClick={() => setText((current) => (current.trim() ? `${current.trim()}, ${tag}` : tag))}
						>
							<PlusIcon />
							{tag}
						</Button>
					))}
				</p>
			) : null}
		</SheetDialog>
	);
}
