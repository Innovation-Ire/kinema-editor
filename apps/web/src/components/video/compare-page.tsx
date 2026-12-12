import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
	ArrowsLeftRightIcon,
	CaretDownIcon,
	CaretLeftIcon,
	ChatCircleTextIcon,
	CopyIcon,
	SlidersHorizontalIcon,
	VideoCameraIcon,
} from "#/components/icons/icons.tsx";
import { SheetDialogBody, SheetDialogContent, SheetDialogHeader } from "#/components/kit/sheet-dialog.tsx";
import { PageHeader } from "#/components/molecules/page-header.tsx";
import {
	type CompareMode,
	type CompareSide,
	CompareStage,
} from "#/components/molecules/player/compare-stage.tsx";
import { PlayerControlBar } from "#/components/molecules/player/player-control-bar.tsx";
import { PlayerStage, useFullscreen } from "#/components/molecules/player/player-stage.tsx";
import {
	createPlayerCommands,
	type PlayerCommands,
	type PlayerElement,
	type PlayerStore,
	usePlayerSelector,
	usePlayerStore,
} from "#/components/molecules/player/player-store.ts";
import { PhotoSurface, PlayerSurface } from "#/components/molecules/player/player-surface.tsx";
import { useStoryboard } from "#/components/molecules/player/storyboard-preview.tsx";
import { type TimelineMarker, TimelineScrubber } from "#/components/molecules/player/timeline-scrubber.tsx";
import { transportShortcuts } from "#/components/molecules/player/transport-shortcuts.ts";
import { VersionSwitcher } from "#/components/molecules/player/version-switcher.tsx";
import { PageError, PageState } from "#/components/shell/route-states.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Dialog, DialogTrigger } from "#/components/ui/dialog.tsx";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuLabel,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuTrigger,
} from "#/components/ui/dropdown-menu.tsx";
import { ToggleGroup, ToggleGroupItem } from "#/components/ui/toggle-group.tsx";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import { useComments } from "#/lib/queries/comments.ts";
import { type MaxResolution, usePlaybackSession } from "#/lib/queries/playback.ts";
import {
	stackVideos,
	useVideo,
	type VideoPageData,
	versionLabel,
	videoQueryOptions,
} from "#/lib/queries/video.ts";
import { useWhoAmI } from "#/lib/queries/whoami.ts";
import { type Shortcut, useShortcuts } from "#/lib/shortcuts.ts";
import { useDocumentTitle } from "#/lib/use-document-title.ts";
import { useMobileViewport } from "#/lib/use-mobile-viewport.ts";
import { useWideViewport } from "#/lib/use-wide-viewport.ts";
import { type Comment, QUERY_KEYS, type Video } from "#shared/contract.ts";
import { isPhoto } from "#shared/photos.ts";
import { FALLBACK_FRAME_RATE } from "#shared/timecode.ts";
import { CompareComments, ComparePicture, CompareTools, fit, IndependentTimeline } from "./compare-tools.tsx";
import { EncodingState, FailedState, PlaybackErrorState, UploadingState } from "./stage-states.tsx";

/* Compare: two versions or looks of a cut
   with linked or independent playheads. Side by side, wipe
   or toggle. While linked, the longer side is the clock; the other follows it, corrected
   when it drifts more than half a frame: set directly while paused, by
   nudging its rate ±2% while playing (it never seeks mid-play unless it is
   a second or more out). Only one side plays sound (the audio menu). */

export type CompareSearch = { a?: string; b?: string; mode?: CompareMode };

const MODE_LABEL: Record<CompareMode, string> = { side: "Side by side", wipe: "Wipe", toggle: "Toggle" };
const MODE_KEY: Record<CompareMode, string> = { side: "1", wipe: "2", toggle: "3" };
const DRIFT_CHECK_MS = 250;
const NUDGE = 0.02;

/** The default A for B: the previous version's pick, else another look of B's version. */
export function defaultCompareA(data: VideoPageData): Video | undefined {
	const { video, versions } = data;
	const all = stackVideos(versions).filter((entry) => entry.id !== video.id);
	const previous = versions
		.filter((group) => group.versionNumber < video.versionNumber)
		.sort((x, y) => y.versionNumber - x.versionNumber)[0];
	if (previous) return previous.variants.find((entry) => entry.picked) ?? previous.variants[0];
	return all.find((entry) => entry.versionNumber === video.versionNumber) ?? all.at(-1);
}

type Side = {
	data: VideoPageData;
	store: PlayerStore;
	playerRef: RefObject<PlayerElement | null>;
};

function useSide(video: Video, maxResolution: MaxResolution) {
	const store = usePlayerStore();
	const playerRef = useRef<PlayerElement | null>(null);
	const session = usePlaybackSession(
		video.id,
		maxResolution,
		video.status === "ready" && !isPhoto(video.codec),
	);
	return { store, playerRef, session };
}

function SidePicture({
	side,
	session,
	muted,
	onToggle,
	onToggleFullscreen,
	onError,
	viewerId,
	teamSlug,
	canEdit,
}: {
	side: Side;
	session: ReturnType<typeof usePlaybackSession>;
	muted: boolean;
	onToggle: () => void;
	onToggleFullscreen: () => void;
	onError: () => void;
	viewerId: string | undefined;
	teamSlug: string;
	canEdit: boolean;
}) {
	const { video } = side.data;
	if (video.status === "uploading")
		return <UploadingState video={video} teamSlug={teamSlug} canEdit={canEdit} />;
	if (video.status === "processing") return <EncodingState />;
	if (video.status === "failed") return <FailedState video={video} canEdit={canEdit} />;
	if (isPhoto(video.codec))
		return <PhotoSurface video={video} store={side.store} onToggleFullscreen={onToggleFullscreen} />;
	if (session.isError && !session.data)
		return <PlaybackErrorState message={session.error.message} onRetry={() => void session.refetch()} />;
	if (!session.data) return null;
	return (
		<PlayerSurface
			session={session.data}
			playerRef={side.playerRef}
			store={side.store}
			videoId={video.id}
			title={video.title}
			viewerId={viewerId}
			aspectRatio={video.width && video.height ? video.width / video.height : 16 / 9}
			muted={muted}
			posterPlay={false}
			onTogglePlay={onToggle}
			onToggleFullscreen={onToggleFullscreen}
			onPlaybackError={onError}
		/>
	);
}

function aspectNote(a: Video, b: Video) {
	if (!a.width || !a.height || !b.width || !b.height) return undefined;
	const ra = a.width / a.height;
	if (Math.abs(ra - b.width / b.height) < 0.01) return undefined;
	const named = Math.abs(ra - 9 / 16) < 0.01 ? "9:16" : Math.abs(ra - 1) < 0.01 ? "1:1" : ra.toFixed(2);
	return `A is ${named}`;
}

export function ComparePage({
	teamSlug,
	videoId,
	search,
}: {
	teamSlug: string;
	videoId: string;
	search: CompareSearch;
}) {
	const base = useVideo(videoId);
	const bId = search.b ?? videoId;
	const bQuery = useVideo(bId);
	const aId = search.a ?? (bQuery.data ? defaultCompareA(bQuery.data)?.id : undefined);
	const aQuery = useQuery({ ...videoQueryOptions(aId ?? ""), enabled: aId !== undefined });

	if (base.isError || bQuery.isError || aQuery.isError) {
		return (
			<>
				<PageHeader title="Compare" />
				<PageError
					error={base.error ?? bQuery.error ?? aQuery.error}
					retrying={base.isFetching}
					onRetry={() => void (aQuery.isError ? aQuery : bQuery.isError ? bQuery : base).refetch()}
				/>
			</>
		);
	}
	if (bQuery.data && !aId) {
		return (
			<>
				<PageHeader title="Compare" />
				<PageState
					icon={<VideoCameraIcon />}
					title="Nothing to compare yet"
					description="Upload another version or look of this cut to compare them."
				/>
			</>
		);
	}
	if (!bQuery.data || !aQuery.data || !aId) {
		return <PageHeader title={undefined} />;
	}
	return (
		<CompareView
			key={`${aId}:${bId}`}
			teamSlug={teamSlug}
			a={aQuery.data}
			b={bQuery.data}
			mode={search.mode ?? "side"}
		/>
	);
}

function CompareView({
	teamSlug,
	a: dataA,
	b: dataB,
	mode: requestedMode,
}: {
	teamSlug: string;
	a: VideoPageData;
	b: VideoPageData;
	mode: CompareMode;
}) {
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const me = useWhoAmI();
	const user = me.data?.user;
	const canEdit = user !== undefined && user.role !== "viewer";
	const isPhone = useMobileViewport();
	const wide = useWideViewport();
	const [maxResolution, setMaxResolution] = useState<MaxResolution>("1080p");
	const sideA = useSide(dataA.video, maxResolution);
	const sideB = useSide(dataB.video, maxResolution);
	const a = useMemo<Side>(
		() => ({ data: dataA, store: sideA.store, playerRef: sideA.playerRef }),
		[dataA, sideA.store, sideA.playerRef],
	);
	const b = useMemo<Side>(
		() => ({ data: dataB, store: sideB.store, playerRef: sideB.playerRef }),
		[dataB, sideB.store, sideB.playerRef],
	);
	const fullscreen = useFullscreen();
	const [wipe, setWipe] = useState(50);
	const [view, setView] = useState(fit);
	const [commentsOpen, setCommentsOpen] = useState(false);
	const [syncPlayback, setSyncPlayback] = useState(true);
	const photoA = isPhoto(dataA.video.codec);
	const photoB = isPhoto(dataB.video.codec);
	const bothPhotos = photoA && photoB;
	const independentA = useMemo(
		() => createPlayerCommands(a.playerRef, a.store, () => a.data.video.frameRate),
		[a],
	);
	const independentB = useMemo(
		() => createPlayerCommands(b.playerRef, b.store, () => b.data.video.frameRate),
		[b],
	);
	const [showing, setShowing] = useState<CompareSide>("B");
	const [audio, setAudio] = useState<CompareSide | "none">(photoB ? "A" : "B");
	const lastAudio = useRef<CompareSide>(photoB ? "A" : "B");

	const readyA = dataA.video.status === "ready";
	const readyB = dataB.video.status === "ready";
	const bothReady = readyA && readyB;
	const canLink = bothReady && !photoA && !photoB;
	const linked = syncPlayback || !canLink;
	const mode: CompareMode = !bothReady
		? "side"
		: isPhone && requestedMode === "side"
			? "wipe"
			: requestedMode;

	const durationA = usePlayerSelector(a.store, (state) => state.duration) || dataA.video.durationSeconds || 0;
	const durationB = usePlayerSelector(b.store, (state) => state.duration) || dataB.video.durationSeconds || 0;
	/* The clock: the longer side (B when equal or when A can't play). */
	const masterIsA = linked
		? readyA && !photoA && (!readyB || photoB || durationA > durationB)
		: showing === "A";
	const master = masterIsA ? a : b;
	const follower = masterIsA ? b : a;
	const duration = linked ? Math.max(durationA, durationB) : masterIsA ? durationA : durationB;
	const shorter = Math.min(durationA, durationB);
	const frameRate = master.data.video.frameRate ?? dataB.video.frameRate;
	const frame = 1 / (frameRate && frameRate > 0 ? frameRate : FALLBACK_FRAME_RATE);
	const withHours = duration >= 3600;
	const masterReady = usePlayerSelector(master.store, (state) => state.ready);
	const masterPaused = usePlayerSelector(master.store, (state) => state.paused);

	useDocumentTitle(`Compare · ${dataB.video.title}`);

	const masterCommands = useMemo(
		() => createPlayerCommands(master.playerRef, master.store, () => frameRate),
		[master.playerRef, master.store, frameRate],
	);

	/* Every command acts on the clock and brings the follower along. */
	const followTo = useCallback(
		(time: number) => {
			const player = follower.playerRef.current;
			if (!player) return;
			const end = Number.isFinite(player.duration) ? player.duration : time;
			player.currentTime = Math.min(end, Math.max(0, time));
			follower.store.set({ currentTime: player.currentTime });
		},
		[follower],
	);
	const linkedCommands = useMemo<PlayerCommands>(
		() => ({
			...masterCommands,
			play: () => {
				masterCommands.play();
				void follower.playerRef.current?.play().catch(() => {});
			},
			pause: () => {
				masterCommands.pause();
				follower.playerRef.current?.pause();
				followTo(master.store.get().currentTime);
			},
			toggle: () => {
				const playing = !master.store.get().paused;
				if (playing) {
					masterCommands.pause();
					follower.playerRef.current?.pause();
					followTo(master.store.get().currentTime);
				} else {
					masterCommands.play();
					void follower.playerRef.current?.play().catch(() => {});
				}
			},
			seek: (seconds) => {
				masterCommands.seek(seconds);
				followTo(seconds);
			},
			seekBy: (seconds) => {
				const at = master.store.get().currentTime + seconds;
				masterCommands.seek(at);
				followTo(at);
			},
			step: (delta) => {
				masterCommands.step(delta);
				follower.playerRef.current?.pause();
				followTo(master.store.get().currentTime);
			},
			setRate: (rate) => {
				masterCommands.setRate(rate);
				const player = follower.playerRef.current;
				if (player) player.playbackRate = rate;
			},
			setVolume: (volume) => {
				for (const side of [a, b]) {
					const player = side.playerRef.current;
					if (player) player.volume = Math.min(1, Math.max(0, volume));
				}
				if (volume > 0 && audio === "none") setAudio(lastAudio.current);
			},
			toggleMute: () => {
				if (audio === "none") setAudio(lastAudio.current);
				else {
					lastAudio.current = audio;
					setAudio("none");
				}
			},
		}),
		[masterCommands, follower, master, followTo, a, b, audio],
	);

	const commands = linked
		? linkedCommands
		: { ...masterCommands, toggleMute: linkedCommands.toggleMute, setVolume: linkedCommands.setVolume };
	const selected = showing === "A" ? a : b;

	const toggleLink = () => {
		const at = selected.store.get().currentTime;
		independentA.pause();
		independentB.pause();
		if (!linked) {
			independentA.seek(at);
			independentB.seek(at);
		}
		setSyncPlayback(!linked);
	};
	function selectSide(name: CompareSide) {
		if (name === showing) return;
		if (!linked) masterCommands.pause();
		setShowing(name);
	}
	function togglePicture(name: CompareSide) {
		selectSide(name);
		if (linked) commands.toggle();
		else (name === "A" ? independentA : independentB).toggle();
	}

	/* Keep the follower in step with the clock. */
	useEffect(() => {
		if (!linked || !canLink) return;
		const timer = setInterval(() => {
			const lead = master.playerRef.current;
			const trail = follower.playerRef.current;
			if (!lead || !trail || !Number.isFinite(trail.duration)) return;
			const target = Math.min(lead.currentTime, trail.duration);
			const drift = trail.currentTime - target;
			if (lead.paused) {
				if (!trail.paused) trail.pause();
				if (Math.abs(drift) > frame / 2) trail.currentTime = target;
				trail.playbackRate = lead.playbackRate;
				return;
			}
			if (lead.currentTime >= trail.duration) return; // The shorter side holds its last frame.
			if (trail.paused) void trail.play().catch(() => {});
			if (Math.abs(drift) >= 1) trail.currentTime = target;
			else if (Math.abs(drift) > frame / 2)
				trail.playbackRate = lead.playbackRate * (1 + (drift > 0 ? -NUDGE : NUDGE));
			else trail.playbackRate = lead.playbackRate;
		}, DRIFT_CHECK_MS);
		return () => clearInterval(timer);
	}, [master, follower, frame, linked, canLink]);

	const commentsA = useComments(dataA.video.id).data?.data;
	const commentsB = useComments(dataB.video.id).data?.data;
	const markers = useMemo<TimelineMarker[]>(() => {
		const toMarker = (comment: Comment, faded: boolean): TimelineMarker => ({
			id: comment.id,
			time: comment.timestampSeconds,
			range:
				comment.range && comment.range.end > comment.range.start
					? [comment.range.start, comment.range.end]
					: undefined,
			tone: comment.resolved ? "resolved" : "open",
			annotated: false,
			author: { name: comment.author.name, avatarUrl: comment.author.avatarUrl },
			text: `${faded ? "A" : "B"} · ${comment.text}`,
			faded,
		});
		return [
			...(commentsA ?? [])
				.filter((comment) => comment.parentId === null)
				.map((comment) => toMarker(comment, true)),
			...(commentsB ?? [])
				.filter((comment) => comment.parentId === null)
				.map((comment) => toMarker(comment, false)),
		];
	}, [commentsA, commentsB]);

	const storyboardUrl = usePlayerSelector(master.store, (state) => state.storyboard);
	const storyboard = useStoryboard(storyboardUrl);

	const setSearch = (next: Partial<{ a: string; b: string; mode: CompareMode }>) =>
		void navigate({
			to: "/t/$teamSlug/v/$videoId/compare",
			params: { teamSlug, videoId: dataB.video.id },
			search: { a: dataA.video.id, b: dataB.video.id, mode: requestedMode, ...next },
			replace: true,
		});
	const swap = () => setSearch({ a: dataB.video.id, b: dataA.video.id });
	const done = () =>
		void navigate({
			to: "/t/$teamSlug/v/$videoId",
			params: { teamSlug, videoId: dataB.video.id },
			search: { t: Number(b.store.get().currentTime.toFixed(3)) },
		});
	const flip = () => selectSide(showing === "A" ? "B" : "A");
	const live = masterReady && !bothPhotos;
	/* The transport keys the review page shares, minus the ones compare
	   leaves out on purpose: its play or pause has no Space-on-a-focused-
	   control rule, and it has no 1-second jumps, rates or captions (it
	   drives two players). Full screen is always on. */
	const transport = transportShortcuts({ prefix: "compare", commands, end: duration, enabled: live });
	const shortcuts: Shortcut[] = [
		{
			id: "compare.link",
			label: "Link playback",
			keys: "Shift+L",
			group: "Page",
			enabled: canLink,
			run: toggleLink,
		},
		{ id: "compare.fit", label: "Fit both pictures", keys: "0", group: "Page", run: () => setView(fit) },
		{
			id: "compare.toggle",
			label: "Play or pause",
			keys: ["Space", "K"],
			group: "Player",
			enabled: live,
			run: commands.toggle,
		},
		transport.back,
		transport.forward,
		transport.prevFrame,
		transport.nextFrame,
		transport.start,
		transport.end,
		transport.mute,
		{ id: "compare.fullscreen", label: "Full screen", keys: "F", group: "Player", run: fullscreen.toggle },
		{
			id: "compare.side",
			label: "Side by side",
			keys: "1",
			group: "Page",
			enabled: bothReady && !isPhone,
			run: () => setSearch({ mode: "side" }),
		},
		{
			id: "compare.wipe",
			label: "Wipe",
			keys: "2",
			group: "Page",
			enabled: bothReady,
			run: () => setSearch({ mode: "wipe" }),
		},
		{
			id: "compare.toggle-mode",
			label: "Toggle",
			keys: "3",
			group: "Page",
			enabled: bothReady,
			run: () => setSearch({ mode: "toggle" }),
		},
		{ id: "compare.swap", label: "Swap A and B", keys: "X", group: "Page", run: swap },
		{
			id: "compare.flip",
			label: "Show the other side",
			keys: "T",
			group: "Page",
			enabled: mode === "toggle",
			run: flip,
		},
		{
			id: "compare.done",
			label: "Done",
			keys: "Escape",
			group: "Page",
			run: commentsOpen ? () => setCommentsOpen(false) : done,
		},
	];
	useShortcuts(shortcuts);

	const invalidate = (side: Side) => () =>
		void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.playback(side.data.video.id, maxResolution) });
	const labelA = `A · ${versionLabel(dataA.video)}`;
	const labelB = `B · ${versionLabel(dataB.video)}`;

	const versionClass =
		"max-w-36 shrink px-2 text-small max-md:h-11 @max-[860px]:max-w-20 @max-[360px]:gap-1 @max-[360px]:px-1 @max-[360px]:[&>svg]:hidden";
	const switchers = (
		<div className="flex min-w-0 items-center rounded-control-sm bg-inset">
			<VersionSwitcher
				video={dataA.video}
				versions={dataA.versions}
				label="A"
				className={versionClass}
				onSwitch={(id) => setSearch({ a: id })}
			/>
			<KeyTooltip label="Swap A and B" shortcut="X">
				<Button
					variant="ghost"
					size="icon-xs"
					className="text-muted-foreground max-md:size-11"
					aria-label="Swap A and B"
					onClick={swap}
				>
					<ArrowsLeftRightIcon />
				</Button>
			</KeyTooltip>
			<VersionSwitcher
				video={dataB.video}
				versions={dataB.versions}
				label="B"
				className={versionClass}
				onSwitch={(id) => setSearch({ b: id })}
			/>
		</div>
	);
	const modes = (
		<ToggleGroup<CompareMode>
			aria-label="Compare mode"
			size="md"
			stretch={isPhone ? "mobile" : undefined}
			className="[&_[data-slot=toggle-group-thumb]]:transition-none"
			disabled={!bothReady}
			value={[mode]}
			onValueChange={(next) => {
				const picked = next.find((entry) => entry !== mode);
				if (picked) setSearch({ mode: picked });
			}}
		>
			{(isPhone ? (["wipe", "toggle"] as const) : (["side", "wipe", "toggle"] as const)).map((value) => (
				<ToggleGroupItem<CompareMode> key={value} value={value} className="px-2 text-small">
					{MODE_LABEL[value]}
					<span className="sr-only"> ({MODE_KEY[value]})</span>
				</ToggleGroupItem>
			))}
		</ToggleGroup>
	);

	const audioMenu = (
		<DropdownMenu>
			<KeyTooltip label="Sound from">
				<DropdownMenuTrigger
					render={
						<Button
							variant="ghost"
							size="xs"
							aria-label={`Sound from: ${audio === "none" ? "none" : audio}`}
							className="font-mono max-md:h-11 max-md:min-w-8 max-md:px-1 min-[22.5rem]:max-md:min-w-10"
						/>
					}
				>
					{audio === "none" ? "Off" : audio}
					<CaretDownIcon className="size-3 text-muted-foreground max-sm:hidden" />
				</DropdownMenuTrigger>
			</KeyTooltip>
			<DropdownMenuContent
				align="end"
				side="top"
				portalRoot={fullscreen.fullscreen ? fullscreen.element : undefined}
			>
				<DropdownMenuRadioGroup
					value={audio}
					onValueChange={(value) => {
						const next = value as CompareSide | "none";
						if (next !== "none") lastAudio.current = next;
						setAudio(next);
					}}
				>
					<DropdownMenuLabel>Sound from</DropdownMenuLabel>
					<DropdownMenuRadioItem value="A">{labelA}</DropdownMenuRadioItem>
					<DropdownMenuRadioItem value="B">{labelB}</DropdownMenuRadioItem>
					<DropdownMenuRadioItem value="none">Both muted</DropdownMenuRadioItem>
				</DropdownMenuRadioGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);

	const tools = (
		<CompareTools
			linked={linked}
			onLink={canLink ? toggleLink : undefined}
			view={view}
			onView={setView}
			inSheet={!wide}
		/>
	);
	const copyLink = (
		<KeyTooltip label="Copy link">
			<Button
				variant="ghost"
				size={!wide ? "lg" : "icon-sm"}
				aria-label="Copy link"
				onClick={() =>
					void navigator.clipboard.writeText(window.location.href).then(
						() => toast.success("Link copied"),
						() => toast.error("Couldn’t copy the link"),
					)
				}
			>
				<CopyIcon />
				{!wide ? "Copy link" : null}
			</Button>
		</KeyTooltip>
	);
	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div
				role="toolbar"
				aria-label="Compare"
				className="@container flex h-14 shrink-0 items-center gap-2 px-3 hairline-b max-md:gap-1 max-md:px-1"
			>
				<KeyTooltip label="Back to the video" shortcut="Esc">
					<Button variant="ghost" size="icon-sm" className="max-md:size-11" aria-label="Done" onClick={done}>
						<CaretLeftIcon className="size-4" />
					</Button>
				</KeyTooltip>
				<span className="min-w-0 max-w-52 truncate pr-2 text-small font-semibold @max-[1024px]:hidden">
					{dataB.video.title}
				</span>
				{switchers}
				<div className="flex-1" />
				{!isPhone ? modes : null}
				<div className="hidden flex-1 md:block" />
				{!wide ? (
					<Dialog>
						<DialogTrigger
							render={
								<Button size="icon-lg" variant="ghost" aria-label="Compare settings" className="size-11" />
							}
						>
							<SlidersHorizontalIcon />
						</DialogTrigger>
						<SheetDialogContent>
							<SheetDialogHeader title="Compare settings" />
							<SheetDialogBody className="flex flex-col gap-4 pb-6">
								{isPhone ? modes : null}
								{tools}
								{copyLink}
							</SheetDialogBody>
						</SheetDialogContent>
					</Dialog>
				) : (
					<>
						{tools}
						<span className="mx-1 h-5 w-px bg-border @max-[860px]:hidden" />
						{copyLink}
					</>
				)}
				<KeyTooltip
					label={commentsOpen ? "Hide comments" : `Comments on ${showing === "A" ? labelA : labelB}`}
				>
					<Button
						size="sm"
						variant="ghost"
						className="text-small aria-pressed:bg-state-selected max-md:h-11 max-md:min-w-11 @max-[360px]:has-[>svg]:px-1"
						aria-label="Compare comments"
						aria-pressed={commentsOpen}
						onClick={() => setCommentsOpen(!commentsOpen)}
					>
						<ChatCircleTextIcon className="size-4" />
						<span className="@max-[1080px]:hidden">Comments</span>
						{markers.length || null}
					</Button>
				</KeyTooltip>
			</div>
			<div className="flex min-h-0 flex-1 max-md:flex-col">
				<PlayerStage
					stageRef={fullscreen.ref}
					fullscreen={fullscreen.fullscreen}
					playing={!masterPaused && !bothPhotos}
					phone={isPhone && commentsOpen}
					className={
						isPhone && commentsOpen
							? "min-h-0 shrink-0 [&:not([data-fullscreen])>[data-slot=player-picture]]:max-h-[34dvh]"
							: "min-h-0 min-w-0 flex-1"
					}
					picture={
						<CompareStage
							mode={mode}
							labelA={labelA}
							labelB={labelB}
							wipe={wipe}
							onWipe={setWipe}
							showing={showing}
							onSelect={selectSide}
							note={mode === "side" ? undefined : aspectNote(dataA.video, dataB.video)}
							a={
								<ComparePicture view={view} onView={setView}>
									<SidePicture
										side={a}
										session={sideA.session}
										muted={audio === "none" || (linked ? audio : showing) !== "A"}
										onToggle={mode === "toggle" ? flip : () => togglePicture("A")}
										onToggleFullscreen={fullscreen.toggle}
										onError={invalidate(a)}
										viewerId={user?.id}
										teamSlug={teamSlug}
										canEdit={canEdit}
									/>
								</ComparePicture>
							}
							b={
								<ComparePicture view={view} onView={setView}>
									<SidePicture
										side={b}
										session={sideB.session}
										muted={audio === "none" || (linked ? audio : showing) !== "B"}
										onToggle={mode === "toggle" ? flip : () => togglePicture("B")}
										onToggleFullscreen={fullscreen.toggle}
										onError={invalidate(b)}
										viewerId={user?.id}
										teamSlug={teamSlug}
										canEdit={canEdit}
									/>
								</ComparePicture>
							}
						/>
					}
					timeline={
						bothPhotos ? null : !linked ? (
							<div>
								<IndependentTimeline
									name="A"
									selected={showing === "A"}
									video={dataA.video}
									store={a.store}
									commands={independentA}
									markers={markers.filter((marker) => marker.faded)}
									onSelect={() => selectSide("A")}
								/>
								<IndependentTimeline
									name="B"
									selected={showing === "B"}
									video={dataB.video}
									store={b.store}
									commands={independentB}
									markers={markers.filter((marker) => !marker.faded)}
									onSelect={() => selectSide("B")}
								/>
							</div>
						) : (
							<TimelineScrubber
								store={master.store}
								duration={duration}
								frameRate={frameRate}
								withHours={withHours}
								disabled={!masterReady}
								markers={markers}
								endedFrom={bothReady && shorter > 0 && shorter < duration ? shorter : null}
								storyboard={isPhone ? undefined : storyboard}
								onSeek={commands.seek}
								onScrubStart={commands.pause}
								onMarker={(id) => {
									const marker = markers.find((entry) => entry.id === id);
									if (marker) {
										commands.pause();
										commands.seek(marker.time);
										selectSide(marker.faded ? "A" : "B");
										setCommentsOpen(true);
									}
								}}
							/>
						)
					}
					controls={
						bothPhotos ? (
							<div className="flex justify-end p-2">
								<Button variant="ghost" size="sm" onClick={fullscreen.toggle}>
									{fullscreen.fullscreen ? "Exit full screen" : "Full screen"}
								</Button>
							</div>
						) : (
							<PlayerControlBar
								store={master.store}
								audioStore={!linked ? master.store : audio === "A" ? a.store : b.store}
								commands={commands}
								frameRate={frameRate}
								withHours={withHours}
								ready={masterReady}
								fullscreen={fullscreen.fullscreen}
								onToggleFullscreen={fullscreen.toggle}
								compact={isPhone || commentsOpen}
								portalRoot={fullscreen.fullscreen ? fullscreen.element : undefined}
								duration={duration}
								extra={linked && canLink ? audioMenu : null}
								quality={
									bothReady
										? {
												value: maxResolution,
												allow4k:
													dataA.video.resolutionTier === "2160p" && dataB.video.resolutionTier === "2160p",
												switching: sideA.session.isPlaceholderData || sideB.session.isPlaceholderData,
												onChange: setMaxResolution,
											}
										: null
								}
							/>
						)
					}
				/>
				{commentsOpen ? (
					<CompareComments
						label={showing === "A" ? labelA : labelB}
						active={showing}
						video={selected.data.video}
						store={selected.store}
						onClose={() => setCommentsOpen(false)}
						onSeek={(seconds) => {
							commands.pause();
							commands.seek(seconds);
						}}
						onPause={commands.pause}
					/>
				) : null}
			</div>
		</div>
	);
}
