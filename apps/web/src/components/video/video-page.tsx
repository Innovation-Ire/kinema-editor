import { useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { toAnnotation } from "#/components/annotate/annotation-editor.tsx";
import { ScissorsIcon, VideoCameraIcon } from "#/components/icons/icons.tsx";
import { PageHeader } from "#/components/molecules/page-header.tsx";
import { PlayerControlBar } from "#/components/molecules/player/player-control-bar.tsx";
import { PlayerPoster } from "#/components/molecules/player/player-poster.tsx";
import { PlayerStage, useFullscreen } from "#/components/molecules/player/player-stage.tsx";
import {
	createPlayerCommands,
	type PlayerElement,
	type TimeSpan,
	usePlayerSelector,
	usePlayerStore,
} from "#/components/molecules/player/player-store.ts";
import type { StageEditor } from "#/components/molecules/player/player-surface.tsx";
import { RangePopover } from "#/components/molecules/player/range-popover.tsx";
import { useStoryboard } from "#/components/molecules/player/storyboard-preview.tsx";
import type { CommentActions } from "#/components/molecules/review/comment-row.tsx";
import { useCommentView, viewThreads } from "#/components/molecules/review/comments-panel.tsx";
import { Composer, type ComposerFocusRequest } from "#/components/molecules/review/composer.tsx";
import { PageError, PageState } from "#/components/shell/route-states.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Sheet, SheetContent, useSheetDismissAbove } from "#/components/ui/sheet.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import { loadedPlayerSurface, loadPlayerSurface } from "#/components/video/player-chunk.ts";
import { ApiRequestError } from "#/lib/api.ts";
import { toastApiError } from "#/lib/api-errors.ts";
import { useComments, useCreateComment, useDeleteComment, useUpdateComment } from "#/lib/queries/comments.ts";
import { type MaxResolution, usePlaybackSession } from "#/lib/queries/playback.ts";
import { useVideoQc } from "#/lib/queries/qc.ts";
import { useCreateSelect } from "#/lib/queries/selects.ts";
import { useShots } from "#/lib/queries/shots-index.ts";
import {
	stackVideos,
	useDeleteVideo,
	useReprocessVideo,
	useUpdateVideo,
	useVideo,
	type VideoPageData,
} from "#/lib/queries/video.ts";
import { useWhoAmI } from "#/lib/queries/whoami.ts";
import { useDocumentTitle } from "#/lib/use-document-title.ts";
import { useLatest } from "#/lib/use-latest.ts";
import { useMobileViewport } from "#/lib/use-mobile-viewport.ts";
import { useWideViewport, WIDE_QUERY } from "#/lib/use-wide-viewport.ts";
import { cn } from "#/lib/utils.ts";
import { type Comment, type CommentAttachment, QUERY_KEYS, type WorkflowStatus } from "#shared/contract.ts";
import { isPhoto } from "#shared/photos.ts";
import { FALLBACK_FRAME_RATE, formatTimecode } from "#shared/timecode.ts";
import { AnnotationDraftsContext, discardDrawing, replyDraftKey } from "./annotation-drafts.tsx";
import { buildCommentsCsv, buildCommentsCsvFilename, downloadTextFile } from "./comment-csv.ts";
import { useReactionsFor } from "./comment-reactions.tsx";
import { DownloadMenu } from "./download-menu.tsx";
import { qcBadgeState } from "./info-sections.tsx";
import type { NewLookMode } from "./new-look-dialog.tsx";
import { drawingHint, useReviewAnnotations } from "./review-annotations.ts";
import { type ReviewDialog, useReviewDialogs } from "./review-dialogs.tsx";
import { FollowingTimeline } from "./review-following.tsx";
import { useReviewHeader } from "./review-header.tsx";
import { useReviewPanel } from "./review-panel.tsx";
import { EncodingState, FailedState, PlaybackErrorState, UploadingState } from "./stage-states.tsx";
import { buildThreads, commentPermissions } from "./threads.ts";
import { useDeepLink } from "./use-deep-link.ts";
import { useSpanPlayback } from "./use-span-playback.ts";
import { originalMayBe4k } from "./video-dialogs.tsx";
import { useReviewShortcuts } from "./video-shortcuts.tsx";
import { ViewHeartbeat } from "./view-heartbeat.tsx";

/* The review page for one video. One player
   column on the dark island: the picture, one timeline, one control bar;
   beside it the side panel (Comments, Info) with the composer pinned at
   its bottom. 768–1023px the panel is a sheet (]); phones stack the
   player, a context row and the panel.

   Speed:
   - The playback session is fetched alongside the video (the route loader
     starts both), not after it.
   - The playhead lives in a small store (molecules/player/player-store.ts),
     not in this component's state: playback re-renders nothing here. The
     few things that follow the playhead subscribe to a coarse slice of it
     in their own leaves: the selected thread (the list and the timeline),
     the annotations on screen (the picture's layer), presence (the
     header's stack) and the seen-by heartbeat.
   - A new comment re-renders the list and the timeline's markers, not the
     picture, the control bar or the header: those elements are memoised
     on the values they draw, and handlers reach them through a ref.
   - The comment list renders its first rows with the page and the rest
     after paint; Info mounts only when opened.

   This file holds the page's state and its composition: the picture, the
   timeline and the control bar. The rest is in its own modules, each a
   hook the page calls in place, so the order of hooks and every memo's
   inputs stay the page's: the playhead's leaves (review-following.tsx),
   drawings (review-annotations.ts), span playback (use-span-playback.ts),
   deep links (use-deep-link.ts), keys and commands (video-shortcuts.tsx),
   the side panel (review-panel.tsx), the header (review-header.tsx) and
   the dialogs (review-dialogs.tsx). */

export type VideoSearch = { t?: number; end?: number; comment?: string };

/* The player is its own chunk (player-chunk.ts): the page, its comments
   and the poster draw without waiting for it. */
const PhotoSurface = lazy(() =>
	import("#/components/molecules/player/player-surface.tsx").then((module) => ({
		default: module.PhotoSurface,
	})),
);
const LazyPlayerSurface = lazy(() =>
	loadPlayerSurface().then((PlayerSurface) => ({ default: PlayerSurface })),
);

export function VideoPage({
	teamSlug,
	videoId,
	search,
}: {
	teamSlug: string;
	videoId: string;
	search: VideoSearch;
}) {
	const videoQuery = useVideo(videoId);
	const data = videoQuery.data;

	if (!data) {
		if (videoQuery.isError) {
			const error = videoQuery.error;
			if (error instanceof ApiRequestError && (error.status === 404 || error.status === 403)) {
				return (
					<>
						<PageHeader title="Video not found" />
						<PageState
							icon={<VideoCameraIcon />}
							title="Video not found"
							description="It may have been deleted, or the link is wrong."
							action={
								<Button render={<Link to="/t/$teamSlug" params={{ teamSlug }} />}>Back to the team</Button>
							}
						/>
					</>
				);
			}
			return (
				<>
					<PageHeader title="Video" />
					<PageError
						error={error}
						retrying={videoQuery.isFetching}
						onRetry={() => void videoQuery.refetch()}
					/>
				</>
			);
		}
		return <LoadingPage />;
	}
	return <ReviewPage key={data.video.id} teamSlug={teamSlug} data={data} search={search} />;
}

/* The page's shape before the video arrives: the header, the dark column
   with the picture's box, and the panel's row skeletons. */
function LoadingPage() {
	const isPhone = useMobileViewport();
	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<PageHeader className="after:opacity-100" title={undefined} />
			<div className="flex min-h-0 flex-1 max-md:flex-col">
				<div className="dark flex min-w-0 flex-1 flex-col bg-black max-md:flex-none">
					<div className={cn("grid min-h-0 w-full place-items-center", isPhone ? "aspect-video" : "flex-1")}>
						<output className="text-small text-muted-foreground">Loading video…</output>
					</div>
					<div className="h-(--timeline-height) px-3">
						<div className="mt-4 h-1 rounded-full bg-foreground/10" />
					</div>
					<div className="h-(--control-bar-height)" />
				</div>
				<div className="flex w-(--panel-side-width) shrink-0 flex-col gap-3 bg-card p-4 hairline-l max-lg:hidden max-md:flex max-md:w-full">
					<Skeleton className="h-6 w-40 rounded-md" />
					<Skeleton className="h-10 w-full rounded-md" />
					<Skeleton className="h-10 w-full rounded-md" />
				</div>
			</div>
		</div>
	);
}

function ReviewPage({
	teamSlug,
	data,
	search,
}: {
	teamSlug: string;
	data: VideoPageData;
	search: VideoSearch;
}) {
	const { video, versions } = data;
	const videoId = video.id;
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const me = useWhoAmI();
	const user = me.data?.user;
	const isPhone = useMobileViewport();
	const isWide = useWideViewport();
	const commentsQuery = useComments(videoId);

	const playerRef = useRef<PlayerElement | null>(null);
	/* Fixed for the page's life, so the player never remounts. */
	const [PlayerSurface] = useState(() => loadedPlayerSurface() ?? LazyPlayerSurface);
	const store = usePlayerStore({ currentTime: search.t ?? 0 });
	const frameRate = video.frameRate;
	const frameRateRef = useRef(frameRate);
	frameRateRef.current = frameRate;
	const commands = useMemo(() => createPlayerCommands(playerRef, store, () => frameRateRef.current), [store]);
	const fullscreen = useFullscreen();
	const [toolbarSlot, setToolbarSlot] = useState<HTMLDivElement | null>(null);

	const [maxResolution, setMaxResolution] = useState<MaxResolution>("1080p");
	const ready = video.status === "ready";
	const photo = isPhoto(video.codec);
	const session = usePlaybackSession(videoId, maxResolution, ready && !photo);
	const storyboardUrl = usePlayerSelector(store, (state) => state.storyboard);
	const storyboard = useStoryboard(storyboardUrl);
	const playerReady = usePlayerSelector(store, (state) => state.ready);
	const paused = usePlayerSelector(store, (state) => state.paused);
	const storeDuration = usePlayerSelector(store, (state) => state.duration);
	const duration = storeDuration || video.durationSeconds || 0;
	const withHours = duration >= 3600;
	const frame = 1 / (frameRate && frameRate > 0 ? frameRate : FALLBACK_FRAME_RATE);

	const [clickedId, setClickedId] = useState<string | null>(search.comment ?? null);
	const [selection, setSelection] = useState<TimeSpan | null>(null);
	const [focusRequest, setFocusRequest] = useState<ComposerFocusRequest | null>(null);
	const [composerFocused, setComposerFocused] = useState(false);
	const [floatingComposer, setFloatingComposer] = useState(false);
	const [panelOpen, setPanelOpen] = useState(true);
	const [sheetOpen, setSheetOpen] = useState(false);
	const [tab, setTab] = useState("comments");
	const [view, setView] = useCommentView();
	const [switcherOpen, setSwitcherOpen] = useState(false);
	const [dialog, setDialog] = useState<ReviewDialog | null>(null);
	const [newLook, setNewLook] = useState<NewLookMode | null>(null);
	const [upgradeRequested, setUpgradeRequested] = useState(false);
	const [originalNot4k, setOriginalNot4k] = useState(false);
	useSheetDismissAbove(WIDE_QUERY, sheetOpen, setSheetOpen);

	const createComment = useCreateComment(videoId, user);
	const updateComment = useUpdateComment(videoId);
	const deleteComment = useDeleteComment(videoId);
	const updateVideo = useUpdateVideo();
	const reprocess = useReprocessVideo(videoId);
	const deleteVideo = useDeleteVideo();

	useDocumentTitle(video.title);

	const isCut = video.kind === "cut";
	const canEdit = user !== undefined && user.role !== "viewer";
	const createSelect = useCreateSelect();
	const canDelete = user !== undefined && (user.role === "admin" || video.uploadedBy.id === user.id);
	const upgradePending =
		video.pendingResolutionTier === "2160p" ||
		(upgradeRequested && video.resolutionTier !== "2160p" && video.status !== "failed") ||
		(video.resolutionTier === "2160p" && video.status === "processing" && video.source.status === "ready");
	const canUpgrade =
		!photo &&
		canEdit &&
		video.resolutionTier === "1080p" &&
		video.source.status === "ready" &&
		!upgradePending &&
		!originalNot4k &&
		originalMayBe4k(video);
	const versionCount = versions.length;
	const canCompare = isCut && stackVideos(versions).length > 1;

	/* Quality checks (header badge, Info section, timeline lane) and shots
	   (Info strip, timeline ticks); both lanes draw only while Info is open. */
	const qcQuery = useVideoQc(videoId, ready && !photo);
	const qcBadge = useMemo(() => qcBadgeState(qcQuery.data), [qcQuery.data]);
	const infoOpen = tab === "info";
	const shotsQuery = useShots(videoId, ready && infoOpen && !photo);
	const reactionsFor = useReactionsFor(videoId, user);

	const comments = commentsQuery.data?.data;
	const threads = useMemo(() => buildThreads(comments ?? []), [comments]);
	const shownThreads = useMemo(() => viewThreads(threads, view, user?.id), [threads, view, user?.id]);
	const timeOrdered = useMemo(
		() => (view.sort === "time" ? shownThreads : viewThreads(threads, { ...view, sort: "time" }, user?.id)),
		[shownThreads, threads, view, user?.id],
	);
	const openCount = useMemo(() => threads.filter((thread) => !thread.comment.resolved).length, [threads]);
	const permissions = useMemo(() => commentPermissions(user), [user]);

	// Playing again hands the selection back to the playhead.
	useEffect(() => {
		if (!paused) setClickedId(null);
	}, [paused]);

	const qcReport = qcQuery.data?.report ?? null;
	const qcLane = useMemo(
		() =>
			infoOpen && qcReport
				? qcReport.checks.flatMap((check) =>
						check.events
							.filter((event) => event.status !== "info")
							.map((event) => ({ time: event.startSeconds, label: `${check.label}: ${event.note}` })),
					)
				: undefined,
		[infoOpen, qcReport],
	);
	const shots = shotsQuery.data;
	const shotTicks = useMemo(
		() => (infoOpen && shots ? shots.slice(1).map((shot) => shot.start) : undefined),
		[infoOpen, shots],
	);

	const seek = useCallback((seconds: number) => commands.seek(seconds), [commands]);

	const showPanel = useCallback(() => {
		if (isWide || isPhone) setPanelOpen(true);
		else setSheetOpen(true);
	}, [isWide, isPhone]);

	const openComposer = useCallback(
		(seconds: number) => {
			if (fullscreen.fullscreen) setFloatingComposer(true);
			else showPanel();
			setTab("comments");
			setFocusRequest({ seconds, nonce: Date.now() });
		},
		[fullscreen.fullscreen, showPanel],
	);

	/* The header's QC badge opens Info at the checks. */
	const openQc = useCallback(() => {
		showPanel();
		setTab("info");
		requestAnimationFrame(() => document.getElementById("info-qc")?.scrollIntoView({ block: "start" }));
	}, [showPanel]);

	const canAnnotate = ready;
	const { annotate, drawing, markers, annotationsAt } = useReviewAnnotations({
		comments,
		threads,
		frame,
		commands,
		seek,
		isPhone,
		setFocusRequest,
	});

	const { loopSpan, setLoopSpan, selectSpan, playSpan } = useSpanPlayback({
		store,
		commands,
		seek,
		selection,
		setSelection,
	});

	useDeepLink({ search, playerReady, comments, seek, selectSpan, setView });

	const copyLink = useCallback(
		(comment?: Comment) => {
			const url = new URL(
				`/t/${encodeURIComponent(teamSlug)}/v/${encodeURIComponent(videoId)}`,
				window.location.origin,
			);
			if (comment) {
				url.searchParams.set("comment", comment.id);
				url.searchParams.set("t", comment.timestampSeconds.toFixed(3));
			}
			void navigator.clipboard.writeText(url.toString()).then(
				() => toast.success(comment ? "Link to comment copied" : "Link copied"),
				() => toast.error("Couldn’t copy the link"),
			);
		},
		[teamSlug, videoId],
	);

	const actions = useMemo<CommentActions>(
		() => ({
			seek: (seconds) => {
				commands.pause();
				seek(seconds);
			},
			select: setClickedId,
			playSpan: (comment) => {
				if (comment.range && comment.range.end > comment.range.start)
					playSpan([comment.range.start, comment.range.end]);
			},
			copyLink: (comment) => copyLink(comment),
			reply: (parent, text, attachments) =>
				createComment.mutate(
					{
						text,
						timestampSeconds: parent.timestampSeconds,
						parentId: parent.id,
						annotation: annotate.take(replyDraftKey(parent.id))?.annotation,
						attachments,
					},
					{ onError: (error) => toastApiError("Couldn’t post your reply", error) },
				),
			edit: (comment, text) =>
				updateComment.mutate(
					{ commentId: comment.id, text },
					{ onError: (error) => toastApiError("Couldn’t save your edit", error) },
				),
			setResolved: (comment, resolved) =>
				updateComment.mutate(
					{ commentId: comment.id, resolved },
					{ onError: (error) => toastApiError("Couldn’t update the comment", error) },
				),
			remove: (comment) =>
				deleteComment.mutate(comment.id, {
					onError: (error) => toastApiError("Couldn’t delete the comment", error),
				}),
			drawReply: canAnnotate
				? (parent) => annotate.start(replyDraftKey(parent.id), parent.timestampSeconds)
				: undefined,
			attachFiles: true,
		}),
		// The mutation objects change identity every render; their mutate functions don't.
		[
			commands,
			seek,
			playSpan,
			copyLink,
			createComment.mutate,
			updateComment.mutate,
			deleteComment.mutate,
			annotate.take,
			annotate.start,
			canAnnotate,
		],
	);

	const onCreate = useCallback(
		(text: string, seconds: number, range: TimeSpan | null, attachments: CommentAttachment[]) => {
			createComment.mutate(
				{
					text,
					timestampSeconds: seconds,
					range: range ? { start: range[0], end: range[1] } : undefined,
					annotation: annotate.take("new")?.annotation,
					attachments,
				},
				{ onError: (error) => toastApiError("Couldn’t post your comment", error) },
			);
			setFloatingComposer(false);
		},
		[createComment.mutate, annotate.take],
	);

	const goTo = useCallback(
		(id: string) => void navigate({ to: "/t/$teamSlug/v/$videoId", params: { teamSlug, videoId: id } }),
		[navigate, teamSlug],
	);
	const saveSelect = () => {
		if (!selection || selection[1] <= selection[0] || createSelect.isPending) return;
		createSelect.mutate(
			{ videoId: video.id, start: selection[0], end: selection[1] },
			{
				onSuccess: (select) => {
					setSelection(null);
					toast.success("Saved as a select", { description: select.name });
				},
				onError: (error) => toastApiError("Couldn’t save the select", error),
			},
		);
	};
	const openCompare = useCallback(
		() => void navigate({ to: "/t/$teamSlug/v/$videoId/compare", params: { teamSlug, videoId } }),
		[navigate, teamSlug, videoId],
	);
	const pickLook = () =>
		updateVideo.mutate(
			{ video, patch: { picked: true } },
			{
				onSuccess: () => toast.success(`Picked “${video.variant ?? "Unnamed"}” for v${video.versionNumber}`),
				onError: (error) => toastApiError("Couldn’t pick this look", error),
			},
		);
	const setStatus = (workflowStatus: WorkflowStatus) =>
		updateVideo.mutate(
			{ video, patch: { workflowStatus } },
			{ onError: (error) => toastApiError("Couldn’t change the review status", error) },
		);
	const toggleSidePanel = () => (isWide ? setPanelOpen((open) => !open) : setSheetOpen((open) => !open));

	useReviewShortcuts({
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
	});

	const exportCsv = () => {
		const csv = buildCommentsCsv(threads, frameRate, withHours);
		downloadTextFile(csv, buildCommentsCsvFilename(video.title));
	};

	/* Handlers for the memoised elements below, always the latest closures. */
	const handlers = useLatest({
		copyLink,
		openCompare,
		pickLook,
		setStatus,
		saveSelect,
		toggleSidePanel,
		openComposer,
		exportCsv,
		onMarker: (id: string) => {
			const thread = threads.find((entry) => entry.comment.id === id);
			if (!thread) return;
			const { range } = thread.comment;
			if (range && range.end > range.start) playSpan([range.start, range.end]);
			else {
				commands.pause();
				seek(thread.comment.timestampSeconds);
			}
			setClickedId(id);
			if (!thread.comment.resolved || view.filter !== "open") return;
			setView((current) => ({ ...current, filter: "all" }));
		},
		onPlaybackError: () =>
			void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.playback(videoId, maxResolution) }),
		rename: (next: string) =>
			updateVideo.mutateAsync({ video, patch: { title: next } }).catch((error: unknown) => {
				toastApiError("Couldn’t rename the video", error);
				throw error;
			}),
	});

	const panel = useReviewPanel({
		data,
		teamSlug,
		store,
		frameRate,
		withHours,
		frame,
		storeDuration,
		ready,
		canEdit,
		canCompare,
		canAnnotate,
		isPhone,
		isWide,
		versionCount,
		commentsQuery,
		threads,
		shownThreads,
		timeOrdered,
		openCount,
		clickedId,
		view,
		setView,
		permissions,
		actions,
		reactionsFor,
		storyboard,
		qcQuery,
		qcReport,
		shotsQuery,
		shots,
		selectSpan,
		openCompare,
		annotate,
		focusRequest,
		selection,
		setSelection,
		onCreate,
		composerFocused,
		setComposerFocused,
		tab,
		setTab,
		setSheetOpen,
		handlers,
	});

	/* The open drawing's editor. It changes when a drawing opens or closes,
	   not with every stroke (strokes go to the draft through onChange). */
	const drawingSession = annotate.drawing;
	const annotateRef = useLatest(annotate);
	const editor = useMemo<StageEditor | null>(
		() =>
			drawingSession
				? {
						id: `${drawingSession.key}@${drawingSession.seconds}`,
						initialShapes: drawingSession.shapes,
						onDone: (shapes) => annotate.finish(toAnnotation(shapes)),
						onChange: (shapes) => annotate.update(toAnnotation(shapes)),
						onDiscard: () => discardDrawing(annotateRef.current, drawingSession.key),
						label: `Drawing on ${formatTimecode(drawingSession.seconds, frameRate, withHours)}`,
						hint: drawingHint(drawingSession.key),
						toolbarSlot,
					}
				: null,
		[drawingSession, annotate.finish, annotate.update, annotateRef, frameRate, withHours, toolbarSlot],
	);

	const sessionData = session.data;
	const sessionError = session.isError && !sessionData ? session.error.message : null;
	const picture = useMemo(() => {
		if (ready && photo)
			return (
				<Suspense fallback={null}>
					<PhotoSurface
						video={video}
						store={store}
						editor={editor}
						annotationsAt={annotationsAt}
						onToggleFullscreen={fullscreen.toggle}
					/>
				</Suspense>
			);
		if (ready && sessionData)
			return (
				<Suspense
					fallback={
						<div className="relative size-full overflow-clip bg-black">
							<PlayerPoster session={sessionData} />
						</div>
					}
				>
					<PlayerSurface
						session={sessionData}
						playerRef={playerRef}
						store={store}
						videoId={videoId}
						title={video.title}
						viewerId={user?.id}
						aspectRatio={video.width && video.height ? video.width / video.height : 16 / 9}
						annotationsAt={annotationsAt}
						editor={editor}
						onPlaybackError={() => handlers.current.onPlaybackError()}
						onToggleFullscreen={fullscreen.toggle}
					/>
				</Suspense>
			);
		if (video.status === "uploading")
			return <UploadingState video={video} teamSlug={teamSlug} canEdit={canEdit} />;
		if (video.status === "processing") return <EncodingState />;
		if (video.status === "failed") return <FailedState video={video} canEdit={canEdit} />;
		if (sessionError !== null)
			return <PlaybackErrorState message={sessionError} onRetry={() => void session.refetch()} />;
		return null;
	}, [
		ready,
		photo,
		sessionData,
		store,
		videoId,
		video,
		user?.id,
		annotationsAt,
		editor,
		handlers,
		fullscreen.toggle,
		teamSlug,
		canEdit,
		sessionError,
		session.refetch,
		PlayerSurface,
	]);

	const selectionPopover = useMemo(
		() =>
			selection && selection[1] > selection[0] && !composerFocused ? (
				<RangePopover
					onComment={() => {
						commands.pause();
						handlers.current.openComposer(selection[0]);
					}}
					loop={loopSpan}
					onLoopChange={(next) => {
						setLoopSpan(next);
						if (next) playSpan(selection);
					}}
					onClear={() => setSelection(null)}
				>
					{canEdit ? (
						<KeyTooltip label="Save the range as a select" shortcut="Shift+S">
							<Button
								variant="ghost"
								size="xs"
								disabled={createSelect.isPending}
								onClick={() => handlers.current.saveSelect()}
							>
								<ScissorsIcon />
								Save as select
							</Button>
						</KeyTooltip>
					) : null}
				</RangePopover>
			) : undefined,
		[
			selection,
			composerFocused,
			commands,
			handlers,
			canEdit,
			createSelect.isPending,
			playSpan,
			loopSpan,
			setLoopSpan,
		],
	);

	const timeline = useMemo(
		() => (
			<FollowingTimeline
				store={store}
				timeOrdered={timeOrdered}
				frame={frame}
				clickedId={clickedId}
				duration={duration}
				frameRate={frameRate}
				withHours={withHours}
				disabled={!ready || !playerReady}
				inert={drawing}
				markers={markers}
				selection={selection}
				shots={shotTicks}
				qc={qcLane}
				storyboard={isPhone ? undefined : storyboard}
				selectionPopover={selectionPopover}
				onSeek={seek}
				onScrubStart={commands.pause}
				onSelect={ready ? setSelection : undefined}
				onMarker={(id) => handlers.current.onMarker(id)}
			/>
		),
		[
			store,
			timeOrdered,
			frame,
			clickedId,
			duration,
			frameRate,
			withHours,
			ready,
			playerReady,
			drawing,
			markers,
			selection,
			shotTicks,
			qcLane,
			isPhone,
			storyboard,
			selectionPopover,
			seek,
			commands.pause,
			handlers,
		],
	);

	const controls = useMemo(
		() => (
			<PlayerControlBar
				store={store}
				commands={commands}
				frameRate={frameRate}
				withHours={withHours}
				ready={ready && playerReady}
				fullscreen={fullscreen.fullscreen}
				onToggleFullscreen={fullscreen.toggle}
				compact={isPhone}
				portalRoot={fullscreen.fullscreen ? fullscreen.element : undefined}
				duration={duration}
				quality={
					ready
						? {
								value: maxResolution,
								allow4k: video.resolutionTier === "2160p",
								switching: session.isPlaceholderData,
								onChange: setMaxResolution,
								onEncode4k: canUpgrade ? () => setDialog("upgrade") : undefined,
								encodePending: upgradePending,
							}
						: null
				}
			/>
		),
		[
			store,
			commands,
			frameRate,
			withHours,
			ready,
			playerReady,
			fullscreen.fullscreen,
			fullscreen.toggle,
			fullscreen.element,
			isPhone,
			duration,
			maxResolution,
			video.resolutionTier,
			session.isPlaceholderData,
			canUpgrade,
			upgradePending,
		],
	);

	const floating =
		fullscreen.fullscreen && floatingComposer ? (
			<div className="w-105 max-w-full rounded-xl bg-card p-2 shadow-(--elevation-3)">
				<Composer
					draftKey="new"
					store={store}
					frameRate={frameRate}
					withHours={withHours}
					focusRequest={focusRequest}
					range={selection}
					onClearRange={() => setSelection(null)}
					onSetRange={setSelection}
					storyboard={storyboard}
					onSubmit={onCreate}
					attachVideoId={videoId}
					onFocusChange={(focused) => {
						if (!focused) setFloatingComposer(false);
					}}
				/>
			</div>
		) : undefined;

	const stage = (
		<PlayerStage
			stageRef={fullscreen.ref}
			fullscreen={fullscreen.fullscreen}
			playing={!paused}
			drawing={drawing}
			phone={isPhone}
			className={isPhone ? "shrink-0" : "min-w-0 flex-1"}
			picture={picture}
			toolbarSlotRef={setToolbarSlot}
			timeline={photo ? null : timeline}
			controls={
				photo ? (
					<div className="flex items-center justify-between px-3 py-1 text-mini text-muted-foreground">
						<span>
							{video.width && video.height ? `${video.width} × ${video.height} · ` : null}
							{video.codec?.split("/")[1]?.toUpperCase()}
						</span>
						<Button variant="ghost" size="xs" onClick={fullscreen.toggle}>
							{fullscreen.fullscreen ? "Exit full screen" : "Full screen"}
						</Button>
					</div>
				) : (
					controls
				)
			}
			floating={floating}
		/>
	);

	const { header, switcher, reviewStatus, statePill, qcChip } = useReviewHeader({
		data,
		teamSlug,
		store,
		commands,
		frameRate,
		withHours,
		selfId: user?.id,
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
	});

	const dialogs = useReviewDialogs({
		data,
		teamSlug,
		storeDuration,
		dialog,
		setDialog,
		newLook,
		setNewLook,
		setUpgradeRequested,
		setOriginalNot4k,
		reprocess,
		deleteVideo,
		navigate,
	});

	return (
		<AnnotationDraftsContext value={canAnnotate ? annotate : null}>
			<ViewHeartbeat videoId={videoId} store={store} enabled={ready && playerReady} />
			<div className="flex min-h-0 flex-1 flex-col">
				{header}
				{isPhone ? (
					<div className="flex min-h-0 flex-1 flex-col">
						{stage}
						{composerFocused ? null : (
							<div className="flex h-12 shrink-0 items-center gap-1 overflow-x-auto px-2 hairline-b [scrollbar-width:none] [&_button]:min-h-11 [&_button]:min-w-11">
								{switcher}
								{reviewStatus}
								{statePill}
								{qcChip}
								<div className="flex-1" />
								<DownloadMenu video={video} />
							</div>
						)}
						{panel}
					</div>
				) : (
					<div className="flex min-h-0 flex-1">
						{stage}
						{isWide && panelOpen ? (
							<aside
								aria-label="Side panel"
								className="flex w-(--panel-side-width) shrink-0 flex-col hairline-l"
							>
								{panel}
							</aside>
						) : null}
						{isWide ? null : (
							<Sheet open={sheetOpen} onOpenChange={setSheetOpen}>
								<SheetContent side="right" aria-label="Comments" className="w-(--panel-side-width) p-0">
									{panel}
								</SheetContent>
							</Sheet>
						)}
					</div>
				)}
				{dialogs}
			</div>
		</AnnotationDraftsContext>
	);
}
