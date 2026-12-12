import { useEffect, useState } from "react";
import type { PlayerStore } from "#/components/molecules/player/player-store.ts";
import { RangePopover } from "#/components/molecules/player/range-popover.tsx";
import { AnchorChip } from "#/components/molecules/review/anchor-chip.tsx";
import { PendingAttachmentChips } from "#/components/molecules/review/comment-attachments.tsx";
import {
	type CommentActions,
	CommentRow,
	CommentThreadRow,
} from "#/components/molecules/review/comment-row.tsx";
import { CommentList, CommentsPanel } from "#/components/molecules/review/comments-panel.tsx";
import { Composer } from "#/components/molecules/review/composer.tsx";
import { MentionMenu } from "#/components/molecules/review/mention-menu.tsx";
import { PresenceStack } from "#/components/molecules/review/presence-stack.tsx";
import { ReviewStatusMenu } from "#/components/molecules/review/review-status-menu.tsx";
import { AnnotationDraftsContext, useAnnotationDrafts } from "#/components/video/annotation-drafts.tsx";
import { commentPermissions } from "#/components/video/threads.ts";
import { OPTIMISTIC_COMMENT_PREFIX } from "#/lib/queries/comments.ts";
import type { Comment, PresenceViewer } from "#shared/contract.ts";
import { Row, Specimen } from "./specimen.tsx";
import { SAMPLE_ANNOTATION } from "./specimens-annotations.tsx";
import { AUTHOR, AUTHOR_B, FPS, useFakePlayer } from "./specimens-player.tsx";

/* Stream B, review: the side panel, comment rows, the composer and its
   anchor, on fixture comments and the kitchen's fake player. */

function fakeComment(
	partial: Partial<Comment> & { id: string; text: string; timestampSeconds: number },
): Comment {
	return {
		videoId: "v",
		stackId: "s",
		folderId: "f",
		parentId: null,
		author: AUTHOR,
		timecode: "",
		range: null,
		annotation: null,
		resolved: false,
		createdAt: Date.now() - 2 * 3600_000,
		updatedAt: Date.now() - 2 * 3600_000,
		editedAt: null,
		etag: "e",
		mentions: [],
		attachments: [],
		...partial,
	} as Comment;
}

const NOOP_ACTIONS: CommentActions = {
	seek: () => {},
	select: () => {},
	copyLink: () => {},
	reply: () => {},
	edit: () => {},
	setResolved: () => {},
	remove: () => {},
};

const PERMISSIONS = commentPermissions({ ...AUTHOR, role: "admin" });

const THREADS = [
	{
		comment: fakeComment({
			id: "c1",
			text: "Pull the grade warmer here, the skin reads green.",
			timestampSeconds: 12.4,
			annotation: SAMPLE_ANNOTATION,
		}),
		replies: [
			fakeComment({
				id: "c1r1",
				parentId: "c1",
				author: AUTHOR_B,
				text: "Agreed, will do in v4.",
				timestampSeconds: 12.4,
			}),
			fakeComment({ id: "c1r2", parentId: "c1", text: "Thanks!", timestampSeconds: 12.4 }),
		],
	},
	{
		comment: fakeComment({
			id: "c2",
			author: AUTHOR_B,
			text: "Trim the pause before the line.",
			timestampSeconds: 30,
			range: { start: 30, end: 38 },
		}),
		replies: [],
	},
	{
		comment: fakeComment({ id: "c3", text: "Music in earlier.", timestampSeconds: 51, resolved: true }),
		replies: [],
	},
	{
		comment: fakeComment({
			id: `${OPTIMISTIC_COMMENT_PREFIX}c4`,
			author: AUTHOR_B,
			text: "Sending this one now",
			timestampSeconds: 55,
		}),
		replies: [],
	},
];

const VIEWERS: PresenceViewer[] = [
	{ connectionId: "1", user: AUTHOR, playheadSeconds: 12.4, isPlaying: true },
	{ connectionId: "2", user: AUTHOR_B, playheadSeconds: 40, isPlaying: false },
	{
		connectionId: "3",
		user: { ...AUTHOR, id: "u3", name: "Cleo Park" },
		playheadSeconds: 3,
		isPlaying: false,
	},
	{
		connectionId: "4",
		user: { ...AUTHOR, id: "u4", name: "Dev Shah" },
		playheadSeconds: 9,
		isPlaying: false,
	},
];

/* The composer with a drawing in its draft: the page's drafts, seeded once. */
function DrawingComposerDemo({ store }: { store: PlayerStore }) {
	const drafts = useAnnotationDrafts({ onStart: () => {} });
	const { restore } = drafts;
	useEffect(() => restore("new", { annotation: SAMPLE_ANNOTATION, seconds: 12.4 }), [restore]);
	return (
		<AnnotationDraftsContext value={drafts}>
			<Composer
				draftKey="new"
				store={store}
				frameRate={FPS}
				withHours={false}
				canDraw
				onDraw={(seconds) => drafts.start("new", seconds)}
				onSubmit={() => {}}
			/>
		</AnnotationDraftsContext>
	);
}

function PanelDemo({ empty = false }: { empty?: boolean }) {
	const [tab, setTab] = useState("comments");
	const { store } = useFakePlayer({ currentTime: 12.4 });
	return (
		<div className="flex h-120 w-90 flex-col overflow-clip rounded-lg hairline">
			<CommentsPanel
				className="min-h-0 flex-1"
				tab={tab}
				onTabChange={setTab}
				tabs={[
					{
						id: "comments",
						label: "Comments",
						count: empty ? 0 : 3,
						render: () => (
							<CommentList
								threads={empty ? [] : THREADS}
								status="success"
								onRetry={() => {}}
								selectedId="c1"
								followSelected={false}
								expanded={false}
								filtered={false}
								frameRate={FPS}
								withHours={false}
								permissions={PERMISSIONS}
								actions={NOOP_ACTIONS}
								canDraw={false}
							/>
						),
					},
					{ id: "info", label: "Info", badge: true, render: () => <p className="p-4 text-small">Info</p> },
				]}
				composer={
					<Composer draftKey="new" store={store} frameRate={FPS} withHours={false} onSubmit={() => {}} />
				}
			/>
		</div>
	);
}

export function ReviewSpecimens() {
	const { store } = useFakePlayer({ currentTime: 12.4 });
	return (
		<Specimen title="Review" description="The side panel, comment rows, the composer and its anchor.">
			<Row label="CommentsPanel: a selected thread with a drawing and replies, a range, resolved, pending; empty">
				<PanelDemo />
				<PanelDemo empty />
			</Row>
			<Row label="CommentRow: replies expanded">
				<div className="w-90">
					<CommentThreadRow
						thread={
							THREADS[0] ?? { comment: fakeComment({ id: "x", text: "", timestampSeconds: 0 }), replies: [] }
						}
						selected={false}
						expanded
						frameRate={FPS}
						withHours={false}
						permissions={PERMISSIONS}
						actions={NOOP_ACTIONS}
					/>
				</div>
				<div className="w-90">
					<CommentRow
						comment={fakeComment({
							id: "via",
							text: "Loudness is 2 LU over the delivery spec at 00:41.",
							timestampSeconds: 41,
							author: { ...AUTHOR, name: "QC agent", via: { keyId: "k", keyName: "qc-bot" } },
						})}
						frameRate={FPS}
						withHours={false}
						permissions={PERMISSIONS}
						actions={NOOP_ACTIONS}
					/>
				</div>
			</Row>
			<Row label="CommentRow with files (a PDF and a clip; images are tiles that load their signed URL), and the composer’s attachment tray: uploading, ready, failed">
				<div className="w-90">
					<CommentRow
						comment={fakeComment({
							id: "files",
							text: "Reference for the end card attached.",
							timestampSeconds: 62,
							attachments: [
								{
									id: "att1",
									kind: "image",
									filename: "end-card.png",
									contentType: "image/png",
									sizeBytes: 482_113,
									width: 1920,
									height: 1080,
									durationSeconds: null,
								},
								{
									id: "att2",
									kind: "pdf",
									filename: "brand-guidelines.pdf",
									contentType: "application/pdf",
									sizeBytes: 3_400_000,
									width: null,
									height: null,
									durationSeconds: null,
								},
								{
									id: "att3",
									kind: "video",
									filename: "pace-reference.mov",
									contentType: "video/quicktime",
									sizeBytes: 48_000_000,
									width: 1920,
									height: 1080,
									durationSeconds: 12,
								},
							],
						})}
						frameRate={FPS}
						withHours={false}
						permissions={PERMISSIONS}
						actions={NOOP_ACTIONS}
					/>
				</div>
				<div className="w-90 rounded-xl bg-inset py-1 shadow-(--shadow-inset)">
					<PendingAttachmentChips
						items={[
							{
								localId: "p1",
								filename: "frame-grab.png",
								kind: "image",
								sizeBytes: 912_000,
								previewUrl: null,
								status: "uploading",
								progress: 0.42,
								attachment: null,
							},
							{
								localId: "p2",
								filename: "notes.pdf",
								kind: "pdf",
								sizeBytes: 120_000,
								previewUrl: null,
								status: "ready",
								progress: 1,
								attachment: null,
							},
							{
								localId: "p3",
								filename: "too-slow.mov",
								kind: "video",
								sizeBytes: 9_000_000,
								previewUrl: null,
								status: "failed",
								progress: 0.1,
								attachment: null,
							},
						]}
						onRemove={() => {}}
					/>
				</div>
			</Row>
			<Row label="Composer: idle (follows the playhead), range, disabled, reply">
				<div className="w-90">
					<Composer draftKey="new" store={store} frameRate={FPS} withHours={false} onSubmit={() => {}} />
				</div>
				<div className="w-90">
					<Composer
						draftKey="new"
						store={store}
						frameRate={FPS}
						withHours={false}
						range={[30, 38]}
						onClearRange={() => {}}
						onSubmit={() => {}}
					/>
				</div>
				<div className="w-90">
					<Composer
						draftKey="new"
						frameRate={FPS}
						withHours={false}
						disabledReason="Comments open when this version is ready."
						onSubmit={() => {}}
					/>
				</div>
				<div className="w-90">
					<Composer
						variant="reply"
						draftKey="reply:c1"
						frameRate={FPS}
						withHours={false}
						placeholder="Reply"
						onSubmit={() => {}}
						onCancel={() => {}}
					/>
				</div>
			</Row>
			<Row label="Composer: an in point marked (I), waiting for its end; a drawing attached (thumbnail chip, ✕ discards with undo)">
				<div className="w-90">
					<Composer
						draftKey="new"
						store={store}
						frameRate={FPS}
						withHours={false}
						range={[8, 8]}
						onClearRange={() => {}}
						onSetRange={() => {}}
						onSubmit={() => {}}
					/>
				</div>
				<div className="w-90">
					<DrawingComposerDemo store={store} />
				</div>
			</Row>
			<Row label="AnchorChip: a frame, held, with Set end (ready; playhead not past the start yet); a span">
				<AnchorChip
					seconds={4.2}
					frameRate={FPS}
					withHours={false}
					onRelease={() => {}}
					onSetEnd={() => {}}
				/>
				<AnchorChip
					seconds={12.4}
					frameRate={FPS}
					withHours={false}
					onRelease={() => {}}
					onSetEnd={() => {}}
					endReady={false}
				/>
				<AnchorChip seconds={30} range={[30, 38]} frameRate={FPS} withHours={false} onRelease={() => {}} />
			</Row>
			<Row label="ReviewStatusMenu, PresenceStack (playing viewers ringed), RangePopover">
				<ReviewStatusMenu status="review" disabled={false} onChange={() => {}} />
				<ReviewStatusMenu status="rework" disabled onChange={() => {}} />
				<PresenceStack viewers={VIEWERS} frameRate={FPS} withHours={false} onSeek={() => {}} />
				<RangePopover onComment={() => {}} onClear={() => {}} onLoopChange={() => {}} />
				<RangePopover onComment={() => {}} onClear={() => {}} loop onLoopChange={() => {}} />
			</Row>
			<Row label="MentionMenu">
				<MentionMenu
					id="mention-demo"
					members={[
						{ id: "u1", name: "Ana Ruiz", email: "ana@example.com", avatarUrl: null },
						{ id: "u2", name: "Sam Rivera", email: "sam@example.com", avatarUrl: null },
					]}
					active={0}
					onPick={() => {}}
					onHover={() => {}}
				/>
			</Row>
		</Specimen>
	);
}
