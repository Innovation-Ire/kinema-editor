import { type ComponentProps, memo, type ReactNode, useContext, useState } from "react";
import { EditorCommentActionsContext } from "#/components/editor/editor-comment-actions.tsx";
import { CommentJobActivity } from "#/components/editor/job-activity.tsx";
import {
	ArrowRightIcon,
	ArrowUUpLeftIcon,
	CheckCircleIcon,
	DotsThreeIcon,
	LinkIcon,
	PencilSimpleIcon,
	RobotIcon,
	TrashIcon,
} from "#/components/icons/icons.tsx";
import { ConfirmDialog, ConfirmSubject } from "#/components/kit/confirm-dialog.tsx";
import { Avatar, AvatarFallback, AvatarImage } from "#/components/ui/avatar.tsx";
import { Button } from "#/components/ui/button.tsx";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "#/components/ui/dropdown-menu.tsx";
import { Textarea } from "#/components/ui/textarea.tsx";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import { replyDraftKey } from "#/components/video/annotation-drafts.tsx";
import { parseCommentLinks } from "#/components/video/comment-links.ts";
import { formatDateTime, formatRelativeTime, initials } from "#/components/video/format.ts";
import type { CommentPermissions, CommentThread } from "#/components/video/threads.ts";
import { Timecode } from "#/components/video/timecode.tsx";
import { isOptimisticComment } from "#/lib/queries/comments.ts";
import { cn } from "#/lib/utils.ts";
import { readAnnotation } from "#shared/annotations.ts";
import type { Comment, CommentAttachment } from "#shared/contract.ts";
import { formatTimecode } from "#shared/timecode.ts";
import { type Storyboard, StoryboardContext } from "../player/storyboard-preview.tsx";
import { DrawingThumb } from "../player/timeline-scrubber.tsx";
import { CommentAttachments } from "./comment-attachments.tsx";
import { Composer } from "./composer.tsx";

/* One comment thread in the side panel. A row: a 20px avatar in a 28px slot, the name, the
   anchor as a mono chip (click seeks and selects), the age right-aligned,
   then the body, a 64×36 drawing if there is one, and "2 replies".
   Resolve, react and ⋯ sit in a reserved 84px slot, shown on hover,
   focus, touch and selection, and while one of their popups is open (the
   popup is portalled out of the row, so neither hover nor focus-within
   holds them).

   Rows stay cheap because a page can hold hundreds: the action keys and
   their menus mount only once a row is hovered, focused or selected (or
   always on touch screens), and replies render only when expanded. */

export type CommentActions = {
	seek: (seconds: number) => void;
	select: (commentId: string) => void;
	/** A span comment's chip: select the span and play it. */
	playSpan?: (comment: Comment) => void;
	copyLink: (comment: Comment) => void;
	reply: (parent: Comment, text: string, attachments?: CommentAttachment[]) => void;
	edit: (comment: Comment, text: string) => void;
	setResolved: (comment: Comment, resolved: boolean) => void;
	remove: (comment: Comment) => void;
	/** Draw on a reply's frame; unset where drawing is off. */
	drawReply?: (parent: Comment) => void;
	/** Replies can carry files (comments stored by the server, not the desktop's local ones). */
	attachFiles?: boolean;
};

const TOUCH = typeof window !== "undefined" && window.matchMedia?.("(hover: none)").matches === true;

function CommentText({ text }: { text: string }) {
	return parseCommentLinks(text).map((part, index) =>
		part.type === "link" ? (
			<a
				// Parts are positional and never reorder.
				// biome-ignore lint/suspicious/noArrayIndexKey: see above
				key={index}
				href={part.href}
				target="_blank"
				rel="noopener noreferrer"
				className="break-all text-foreground underline decoration-foreground/30 underline-offset-[3px] hover:decoration-foreground"
			>
				{part.value}
			</a>
		) : (
			part.value
		),
	);
}

function EditBox({
	initial,
	onSave,
	onCancel,
}: {
	initial: string;
	onSave: (text: string) => void;
	onCancel: () => void;
}) {
	const [text, setText] = useState(initial);
	const save = () => {
		const trimmed = text.trim();
		if (trimmed && trimmed !== initial) onSave(trimmed);
		else onCancel();
	};
	return (
		<form
			className="mt-1 flex flex-col gap-2"
			onSubmit={(event) => {
				event.preventDefault();
				save();
			}}
		>
			<Textarea
				autoFocus
				aria-label="Edit comment"
				rows={2}
				value={text}
				className="max-h-48 min-h-0"
				onChange={(event) => setText(event.target.value)}
				onKeyDown={(event) => {
					if (event.nativeEvent.isComposing) return;
					if (event.key === "Enter" && !event.shiftKey) {
						event.preventDefault();
						save();
					} else if (event.key === "Escape") {
						event.preventDefault();
						onCancel();
					}
				}}
			/>
			<div className="flex justify-end gap-toolbar">
				<Button type="button" variant="ghost" size="xs" onClick={onCancel}>
					Cancel
				</Button>
				<Button type="submit" size="xs" disabled={!text.trim() || text.trim() === initial}>
					Save
				</Button>
			</div>
		</form>
	);
}

function RowActions({
	comment,
	isReply,
	permissions,
	actions,
	onReply,
	onEdit,
	onDelete,
	reactions,
}: {
	comment: Comment;
	isReply: boolean;
	permissions: CommentPermissions;
	actions: CommentActions;
	onReply?: () => void;
	onEdit: () => void;
	onDelete: () => void;
	reactions?: ReactNode;
}) {
	const editorActions = useContext(EditorCommentActionsContext);
	const optimistic = isOptimisticComment(comment);
	const canModify = permissions.canModify(comment) && !optimistic;
	const canResolve = !isReply && permissions.canResolve && !optimistic;
	return (
		<>
			{canResolve ? (
				<KeyTooltip label={comment.resolved ? "Reopen" : "Resolve"} shortcut="R">
					<Button
						variant="ghost"
						size="icon-xs"
						aria-label={comment.resolved ? "Reopen comment" : "Resolve comment"}
						aria-pressed={comment.resolved}
						onClick={() => actions.setResolved(comment, !comment.resolved)}
						className={cn(comment.resolved && "text-status-ready-ink")}
					>
						<CheckCircleIcon weight={comment.resolved ? "fill" : "regular"} />
					</Button>
				</KeyTooltip>
			) : null}
			{reactions}
			<DropdownMenu>
				<DropdownMenuTrigger
					render={
						<Button variant="ghost" size="icon-xs" aria-label="Comment actions" disabled={optimistic} />
					}
				>
					<DotsThreeIcon weight="bold" />
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end" className="min-w-44">
					{onReply ? (
						<DropdownMenuItem onClick={onReply}>
							<ArrowUUpLeftIcon />
							Reply
						</DropdownMenuItem>
					) : null}
					{editorActions && !optimistic && !comment.author.via && !comment.agentJobId && (
						<>
							<DropdownMenuItem onClick={() => editorActions.ask(comment)}>
								<RobotIcon />
								Ask the agent
							</DropdownMenuItem>
							{editorActions.requestEdit && (
								<DropdownMenuItem onClick={() => editorActions.requestEdit?.(comment)}>
									<RobotIcon />
									Request edit
								</DropdownMenuItem>
							)}
							<DropdownMenuSeparator />
						</>
					)}
					<DropdownMenuItem onClick={() => actions.copyLink(comment)}>
						<LinkIcon />
						Copy link
					</DropdownMenuItem>
					{canModify ? (
						<>
							<DropdownMenuItem onClick={onEdit}>
								<PencilSimpleIcon />
								Edit
							</DropdownMenuItem>
							<DropdownMenuSeparator />
							<DropdownMenuItem variant="destructive" onClick={onDelete}>
								<TrashIcon />
								Delete
							</DropdownMenuItem>
						</>
					) : null}
				</DropdownMenuContent>
			</DropdownMenu>
		</>
	);
}

/** One comment: a thread's first or a reply. */
/* A row's drawing on its frame. Uses the storyboard prop when a caller passes
   one, else StoryboardContext (comments-panel), so only this leaf re-renders
   when the storyboard arrives. */
function RowDrawingThumb({ storyboard, ...rest }: ComponentProps<typeof DrawingThumb>) {
	const fromContext = useContext(StoryboardContext);
	return <DrawingThumb storyboard={storyboard ?? fromContext} {...rest} />;
}

export function CommentRow({
	comment,
	isReply = false,
	selected = false,
	frameRate,
	withHours,
	permissions,
	actions,
	storyboard,
	onReply,
	reactions,
	footer,
}: {
	comment: Comment;
	isReply?: boolean;
	selected?: boolean;
	frameRate: number | null;
	withHours: boolean;
	permissions: CommentPermissions;
	actions: CommentActions;
	storyboard?: Storyboard;
	onReply?: () => void;
	/** B3: reaction chips under the body, and the react key in the actions. */
	reactions?: { bar?: ReactNode; trigger?: ReactNode };
	/** Under the body: "2 replies". */
	footer?: ReactNode;
}) {
	const agent = useContext(EditorCommentActionsContext);
	const [awake, setAwake] = useState(TOUCH);
	const [editing, setEditing] = useState(false);
	const [confirming, setConfirming] = useState(false);
	const optimistic = isOptimisticComment(comment);
	const range = comment.range && comment.range.end > comment.range.start ? comment.range : null;
	const annotation = readAnnotation(comment);
	const via = comment.author.via;
	const timecode = formatTimecode(comment.timestampSeconds, frameRate, withHours);
	const showActions = awake || selected || editing;

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: hover and focus only mount the row's action keys; the anchor chip is the keyboard way to select
		<div
			data-comment-id={comment.id}
			data-selected={selected || undefined}
			className={cn(
				"group/row flex scroll-my-2 gap-1 rounded-lg px-2 py-2.5 transition-[background-color] duration-(--duration-fast) ease-out",
				selected && !isReply && "bg-state-selected",
				// CommentList's painted selection while a video plays (comments-panel.tsx).
				!isReply && "data-[following]:bg-state-selected",
				optimistic && "opacity-60",
			)}
			onPointerEnter={() => setAwake(true)}
			onFocus={() => setAwake(true)}
		>
			<div className="flex w-7 shrink-0 pt-0.5">
				<Avatar size={20}>
					<AvatarImage src={comment.author.avatarUrl ?? undefined} />
					<AvatarFallback>{initials(comment.author.name)}</AvatarFallback>
				</Avatar>
			</div>
			<div className="flex min-w-0 flex-1 flex-col gap-1" aria-busy={optimistic || undefined}>
				<div className="flex h-6 min-w-0 items-center gap-2 max-md:min-h-10 max-md:gap-1.5">
					<span className="min-w-0 truncate text-small font-medium text-foreground">
						{comment.author.name}
					</span>
					{isReply ? null : (
						<Button
							variant="text"
							size={null}
							className="h-5 shrink-0 gap-0.5 rounded-xs bg-muted px-1 font-mono text-micro font-normal text-foreground tabular-nums hover:bg-state-hover"
							aria-label={
								range
									? `Go to ${timecode} to ${formatTimecode(range.end, frameRate, withHours)} and play it`
									: `Go to ${timecode}`
							}
							onClick={() => {
								if (range && actions.playSpan) actions.playSpan(comment);
								else actions.seek(comment.timestampSeconds);
								actions.select(comment.id);
							}}
						>
							<Timecode seconds={comment.timestampSeconds} frameRate={frameRate} withHours={withHours} />
							{range ? (
								<>
									<ArrowRightIcon aria-hidden className="size-2.5 text-muted-foreground" />
									<Timecode seconds={range.end} frameRate={frameRate} withHours={withHours} />
								</>
							) : null}
						</Button>
					)}
					{comment.resolved && !isReply ? (
						<CheckCircleIcon
							weight="fill"
							aria-label="Resolved"
							className="size-3 shrink-0 text-status-ready-ink"
						/>
					) : null}
					<time
						dateTime={new Date(comment.createdAt).toISOString()}
						title={formatDateTime(comment.createdAt)}
						className={cn(
							"ml-auto shrink-0 text-mini text-muted-foreground tabular-nums",
							showActions &&
								"group-hover/row:hidden group-focus-within/row:hidden group-data-selected/row:hidden group-has-data-popup-open/row:hidden",
							TOUCH && "hidden",
						)}
					>
						{formatRelativeTime(comment.createdAt)}
						{comment.editedAt != null ? " · edited" : ""}
					</time>
					{showActions ? (
						<div
							className={cn(
								"ml-auto hidden shrink-0 items-center max-md:[&_button]:size-10 max-md:[&_button_svg]:size-4 group-hover/row:flex group-focus-within/row:flex group-data-selected/row:flex has-data-popup-open:flex",
								(TOUCH || editing) && "flex",
							)}
						>
							<RowActions
								comment={comment}
								isReply={isReply}
								permissions={permissions}
								actions={actions}
								onReply={onReply}
								onEdit={() => setEditing(true)}
								onDelete={() => setConfirming(true)}
								reactions={reactions?.trigger}
							/>
						</div>
					) : null}
				</div>
				{via ? (
					<p className="flex min-w-0 items-center gap-1 text-mini text-muted-foreground">
						<RobotIcon className="size-3 shrink-0" aria-hidden />
						<span className="truncate">via {via.keyName ?? "an API key"}</span>
					</p>
				) : null}
				{editing ? (
					<EditBox
						initial={comment.text}
						onCancel={() => setEditing(false)}
						onSave={(text) => {
							actions.edit(comment, text);
							setEditing(false);
						}}
					/>
				) : (
					<p
						className={cn(
							"text-regular break-words whitespace-pre-wrap",
							comment.resolved && !isReply ? "text-muted-foreground" : "text-foreground",
						)}
					>
						<CommentText text={comment.text} />
					</p>
				)}
				{comment.agentJobId && <CommentJobActivity jobId={comment.agentJobId} videoId={comment.videoId} />}
				{comment.attachments?.length ? (
					<CommentAttachments videoId={comment.videoId} attachments={comment.attachments} />
				) : null}
				{annotation ? (
					<Button
						variant="text"
						size={null}
						aria-label={`Show the drawing at ${timecode}`}
						className="w-fit rounded-sm p-0"
						onClick={() => {
							actions.seek(comment.timestampSeconds);
							actions.select(comment.parentId ?? comment.id);
						}}
					>
						<RowDrawingThumb
							storyboard={storyboard}
							seconds={comment.timestampSeconds}
							annotation={annotation}
						/>
					</Button>
				) : null}
				{agent?.requestEdit &&
					!editing &&
					!isReply &&
					!optimistic &&
					!via &&
					!comment.agentJobId &&
					!comment.resolved &&
					comment.text && (
						<Button
							type="button"
							variant="text"
							size="xs"
							className="w-fit"
							onClick={() => agent.requestEdit?.(comment)}
						>
							Request edit
						</Button>
					)}
				{reactions?.bar}
				{footer}
			</div>
			{confirming ? (
				<ConfirmDialog
					open
					onOpenChange={setConfirming}
					title={isReply ? "Delete this reply?" : "Delete this comment?"}
					description={
						isReply
							? "The reply is removed for everyone."
							: "The comment and its replies are removed for everyone."
					}
					subject={<ConfirmSubject title={comment.text} meta={`${comment.author.name} · ${timecode}`} />}
					confirmLabel={isReply ? "Delete reply" : "Delete comment"}
					onConfirm={() => {
						setConfirming(false);
						actions.remove(comment);
					}}
				/>
			) : null}
		</div>
	);
}

/** A thread: its first comment, "N replies", and the replies and reply box when open. */
export const CommentThreadRow = memo(function CommentThreadRow({
	thread,
	selected,
	expanded: expandedDefault = false,
	frameRate,
	withHours,
	permissions,
	actions,
	storyboard,
	canDraw = false,
	reactionsFor,
}: {
	thread: CommentThread;
	selected: boolean;
	/** Replies show without a click (the panel's "Show replies expanded"). */
	expanded?: boolean;
	frameRate: number | null;
	withHours: boolean;
	permissions: CommentPermissions;
	actions: CommentActions;
	storyboard?: Storyboard;
	canDraw?: boolean;
	reactionsFor?: (comment: Comment) => { bar?: ReactNode; trigger?: ReactNode } | undefined;
}) {
	const { comment, replies } = thread;
	const [open, setOpen] = useState<boolean | null>(null);
	const [replying, setReplying] = useState(false);
	const expanded =
		open ??
		(expandedDefault || (selected && !comment.resolved) || replies.some((reply) => !!reply.agentJobId));
	const canReply = !isOptimisticComment(comment);
	const startReply = canReply
		? () => {
				setOpen(true);
				setReplying(true);
			}
		: undefined;

	return (
		<article aria-label={`Comment by ${comment.author.name}`} className="flex flex-col">
			<CommentRow
				comment={comment}
				selected={selected}
				frameRate={frameRate}
				withHours={withHours}
				permissions={permissions}
				actions={actions}
				storyboard={storyboard}
				onReply={startReply}
				reactions={reactionsFor?.(comment)}
				footer={
					replies.length > 0 || (canReply && !replying) ? (
						<div className="flex items-center gap-3">
							{replies.length > 0 ? (
								<Button
									variant="text"
									size="inline"
									aria-expanded={expanded}
									className="text-mini text-muted-foreground hover:text-foreground max-md:min-h-10"
									onClick={() => setOpen(!expanded)}
								>
									{replies.length === 1 ? "1 reply" : `${replies.length} replies`}
								</Button>
							) : null}
							{canReply && !replying && (selected || replies.length === 0) ? (
								<Button
									variant="text"
									size="inline"
									className={cn(
										"text-mini text-muted-foreground hover:text-foreground",
										!selected && "hidden group-hover/row:inline-flex group-focus-within/row:inline-flex",
										TOUCH && "inline-flex",
									)}
									onClick={startReply}
								>
									Reply
								</Button>
							) : null}
						</div>
					) : null
				}
			/>
			{expanded && replies.length > 0 ? (
				<div className="flex flex-col pl-7">
					{replies.map((reply) => (
						<CommentRow
							key={reply.id}
							comment={reply}
							isReply
							frameRate={frameRate}
							withHours={withHours}
							permissions={permissions}
							actions={actions}
							storyboard={storyboard}
							reactions={reactionsFor?.(reply)}
						/>
					))}
				</div>
			) : null}
			{replying ? (
				<div className="pt-1 pr-2 pb-2 pl-9">
					<Composer
						variant="reply"
						draftKey={replyDraftKey(comment.id)}
						frameRate={frameRate}
						withHours={withHours}
						replySeconds={comment.timestampSeconds}
						placeholder="Reply"
						canDraw={canDraw && actions.drawReply !== undefined}
						onDraw={() => actions.drawReply?.(comment)}
						attachVideoId={actions.attachFiles ? comment.videoId : undefined}
						onSubmit={(text, _seconds, _range, attachments) => {
							actions.reply(comment, text, attachments);
							setReplying(false);
						}}
						onCancel={() => setReplying(false)}
					/>
				</div>
			) : null}
		</article>
	);
});
