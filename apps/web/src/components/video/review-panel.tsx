import { type Dispatch, type RefObject, type SetStateAction, useMemo, useState } from "react";
import { EditorCommentActionsContext } from "#/components/editor/editor-comment-actions.tsx";
import { XIcon } from "#/components/icons/icons.tsx";
import type { PlayerStore, TimeSpan } from "#/components/molecules/player/player-store.ts";
import type { useStoryboard } from "#/components/molecules/player/storyboard-preview.tsx";
import type { CommentActions } from "#/components/molecules/review/comment-row.tsx";
import {
	CommentsPanel,
	CommentsToolbar,
	type CommentView,
	type PanelTab,
} from "#/components/molecules/review/comments-panel.tsx";
import { Composer, type ComposerFocusRequest } from "#/components/molecules/review/composer.tsx";
import { Button } from "#/components/ui/button.tsx";
import type { useComments } from "#/lib/queries/comments.ts";
import type { useVideoQc } from "#/lib/queries/qc.ts";
import type { useShots } from "#/lib/queries/shots-index.ts";
import type { VideoPageData } from "#/lib/queries/video.ts";
import type { CommentAttachment } from "#shared/contract.ts";
import { isPhoto } from "#shared/photos.ts";
import type { AnnotationDrafts } from "./annotation-drafts.tsx";
import type { useReactionsFor } from "./comment-reactions.tsx";
import { InfoPanel } from "./info-panel.tsx";
import { QcSection, SeenBySection, ShotsStrip } from "./info-sections.tsx";
import { LinkedFootage } from "./linked-footage.tsx";
import { MetadataSection } from "./metadata.tsx";
import { useReviewAgent } from "./review-agent.tsx";
import { FollowingCommentList } from "./review-following.tsx";
import type { CommentPermissions, CommentThread } from "./threads.ts";
import { type TranscriptDraft, TranscriptPanel } from "./transcript-panel.tsx";

/* The review page's side panel (video-page.tsx): the Comments and Info
   tabs and the composer pinned under them. The page decides where the
   panel sits (beside the player, in a sheet, or under it on phones); the
   composer and the comments toolbar are memoised on what they draw, so a
   new comment doesn't re-render them. Info mounts only when opened. */

const NO_COMMENTS_REASON = "Comments open when this version is ready.";

export function useReviewPanel({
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
}: {
	data: VideoPageData;
	teamSlug: string;
	store: PlayerStore;
	frameRate: number | null;
	withHours: boolean;
	frame: number;
	storeDuration: number;
	ready: boolean;
	canEdit: boolean;
	canCompare: boolean;
	canAnnotate: boolean;
	isPhone: boolean;
	isWide: boolean;
	versionCount: number;
	commentsQuery: ReturnType<typeof useComments>;
	threads: readonly CommentThread[];
	shownThreads: readonly CommentThread[];
	timeOrdered: readonly CommentThread[];
	openCount: number;
	clickedId: string | null;
	view: CommentView;
	setView: Dispatch<SetStateAction<CommentView>>;
	permissions: CommentPermissions;
	actions: CommentActions;
	reactionsFor: ReturnType<typeof useReactionsFor>;
	storyboard: ReturnType<typeof useStoryboard>;
	qcQuery: ReturnType<typeof useVideoQc>;
	qcReport: NonNullable<ReturnType<typeof useVideoQc>["data"]>["report"];
	shotsQuery: ReturnType<typeof useShots>;
	shots: ReturnType<typeof useShots>["data"];
	selectSpan: (start: number, end: number | null) => void;
	openCompare: () => void;
	annotate: AnnotationDrafts;
	focusRequest: ComposerFocusRequest | null;
	selection: TimeSpan | null;
	setSelection: Dispatch<SetStateAction<TimeSpan | null>>;
	onCreate: (text: string, seconds: number, range: TimeSpan | null, attachments: CommentAttachment[]) => void;
	composerFocused: boolean;
	setComposerFocused: (focused: boolean) => void;
	tab: string;
	setTab: (id: string) => void;
	setSheetOpen: (open: boolean) => void;
	handlers: RefObject<{ exportCsv: () => void }>;
}) {
	const { video } = data;
	const videoId = video.id;
	const photo = isPhoto(video.codec);
	const [draft, setDraft] = useState<TranscriptDraft | null>(null);

	const agent = useReviewAgent(video, teamSlug, store, selection, actions.seek, ready);
	const canExport = threads.length > 0;
	const commentsToolbar = useMemo(
		() => (
			<CommentsToolbar
				view={view}
				onViewChange={setView}
				onExport={() => handlers.current.exportCsv()}
				canExport={canExport}
			/>
		),
		[view, setView, canExport, handlers],
	);

	const tabs: PanelTab[] = [
		{
			id: "comments",
			label: "Comments",
			count: openCount,
			toolbar: commentsToolbar,
			render: () => (
				<EditorCommentActionsContext.Provider value={agent?.actions ?? null}>
					<FollowingCommentList
						store={store}
						timeOrdered={timeOrdered}
						frame={frame}
						clickedId={clickedId}
						threads={shownThreads}
						status={commentsQuery.status}
						onRetry={commentsQuery.refetch}
						expanded={view.expanded}
						filtered={shownThreads.length < threads.length}
						frameRate={frameRate}
						withHours={withHours}
						permissions={permissions}
						actions={actions}
						storyboard={storyboard}
						canDraw={canAnnotate}
						reactionsFor={reactionsFor}
					/>
				</EditorCommentActionsContext.Provider>
			),
		},
		{
			id: "info",
			label: "Info",
			badge: qcReport !== null && qcReport.summary !== "pass",
			render: () => (
				<InfoPanel
					video={video}
					versionCount={versionCount}
					durationSeconds={storeDuration || video.durationSeconds}
					onCompare={canCompare ? openCompare : undefined}
					seenBy={ready ? <SeenBySection videoId={videoId} /> : undefined}
					footage={
						<>
							<MetadataSection video={video} canEdit={canEdit} />
							<LinkedFootage video={video} linked={data.links} teamSlug={teamSlug} canEdit={canEdit} />
						</>
					}
					extra={
						ready && !photo ? (
							<>
								<QcSection
									videoId={videoId}
									qc={qcQuery.data}
									status={qcQuery.status}
									canRun={canEdit}
									frameRate={frameRate}
									withHours={withHours}
									onSeekRange={selectSpan}
								/>
								<ShotsStrip
									shots={shots}
									status={shotsQuery.status}
									store={store}
									frameRate={frameRate}
									withHours={withHours}
									videoHref={(start, end) =>
										`/t/${teamSlug}/v/${videoId}?t=${Math.round(start * 1000) / 1000}&end=${Math.round(end * 1000) / 1000}`
									}
									contactSheetHref={`/t/${teamSlug}/v/${videoId}/shots`}
								/>
							</>
						) : undefined
					}
				/>
			),
		},
	];

	if (ready && !photo)
		tabs.splice(1, 0, {
			id: "transcript",
			label: "Transcript",
			badge: draft !== null,
			render: () => (
				<TranscriptPanel
					frameRate={frameRate}
					withHours={withHours}
					videoId={videoId}
					store={store}
					canEdit={canEdit}
					onSeek={actions.seek}
					draft={draft}
					setDraft={setDraft}
				/>
			),
		});
	const composer = useMemo(
		() => (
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
				disabledReason={ready ? null : NO_COMMENTS_REASON}
				canDraw={canAnnotate}
				onDraw={(seconds) => annotate.start("new", seconds)}
				onSeek={actions.seek}
				onSubmit={onCreate}
				onFocusChange={setComposerFocused}
				attachVideoId={videoId}
			/>
		),
		[
			store,
			frameRate,
			withHours,
			focusRequest,
			selection,
			storyboard,
			ready,
			canAnnotate,
			annotate.start,
			actions.seek,
			onCreate,
			videoId,
			setSelection,
			setComposerFocused,
		],
	);

	return (
		<CommentsPanel
			tabs={tabs}
			tab={tab}
			onTabChange={setTab}
			composer={
				tab === "comments" ? (
					<>
						{agent?.controls}
						<div hidden={agent?.writing} className={agent ? "mt-2" : undefined}>
							{composer}
						</div>
					</>
				) : undefined
			}
			chromeHidden={isPhone && composerFocused}
			className="min-h-0 flex-1"
			headerAction={
				!isPhone && !isWide ? (
					<Button
						variant="ghost"
						size="icon-xs"
						aria-label="Close the side panel"
						onClick={() => setSheetOpen(false)}
					>
						<XIcon />
					</Button>
				) : undefined
			}
		/>
	);
}
