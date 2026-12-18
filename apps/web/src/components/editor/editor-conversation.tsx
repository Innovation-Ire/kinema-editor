import { useEffect, useRef, useState } from "react";
import { SegmentedControl } from "#/components/kit/segmented-control.tsx";
import { type CommentActions, CommentRow } from "#/components/molecules/review/comment-row.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Textarea } from "#/components/ui/textarea.tsx";
import {
	type EditorAction,
	type EditorOrigin,
	type EditorRevision,
	type EditorSequence,
	type EditorSession,
	editorPath,
	parseEditorRange,
	useEditorCommand,
} from "#/lib/queries/editor.ts";
import type { Annotation } from "#shared/annotations.ts";
import type { Comment } from "#shared/contract.ts";
import { EditorCommentActionsContext } from "./editor-comment-actions.tsx";
import { EditorError, EditorField } from "./editor-controls.tsx";

export function EditorConversation({
	session,
	sequence,
	revision,
	frame,
	onRevision,
	annotation,
	onClearAnnotation,
	onSeek,
	commentId,
}: {
	session: EditorSession;
	sequence: EditorSequence;
	revision: EditorRevision;
	frame: number;
	onRevision: (id: string) => void;
	annotation: { annotation: Annotation; frame: number } | null;
	onClearAnnotation: () => void;
	onSeek: (seconds: number) => void;
	commentId?: string;
}) {
	const [mode, setMode] = useState<EditorAction>("discussion");
	const [text, setText] = useState("");
	const [start, setStart] = useState("");
	const [end, setEnd] = useState("");
	const previousRevision = useRef(revision.id);
	useEffect(() => {
		if (previousRevision.current !== revision.id) {
			setStart("");
			setEnd("");
			previousRevision.current = revision.id;
		}
	}, [revision.id]);
	const [origin, setOrigin] = useState<EditorOrigin>();
	const [followUp, setFollowUp] = useState<string>();
	const [error, setError] = useState<unknown>(null);
	const [sent, setSent] = useState(false);
	const attempt = useRef<{ body: string; key: string } | null>(null);
	const textarea = useRef<HTMLTextAreaElement>(null);
	const command = useEditorCommand(session);
	const owner = session.user?.role === "owner";
	const modelReady = sequence.model.status === "connected" && !!sequence.model.verifiedAt;
	const rate = revision.frameRate.numerator / revision.frameRate.denominator;
	const begin = (action: EditorAction, comment: Comment) => {
		onSeek(comment.timestampSeconds);
		setMode(action);
		setText(action === "discussion" ? "" : comment.text);
		setFollowUp(undefined);
		setOrigin({
			commentId: comment.id,
			parentId: comment.parentId ?? comment.id,
			videoId: comment.videoId,
			revisionId: revision.id,
		});
		setStart(String(Math.floor((comment.range?.start ?? comment.timestampSeconds) * rate)));
		setEnd(
			String(
				Math.min(
					revision.durationFrames,
					Math.max(
						Math.floor((comment.range?.end ?? comment.timestampSeconds) * rate),
						Math.floor(comment.timestampSeconds * rate) + 1,
					),
				),
			),
		);
		textarea.current?.focus();
	};
	const linkedComment = useRef<string | undefined>(undefined);
	useEffect(() => {
		if (!commentId || linkedComment.current === commentId) return;
		const comment = sequence.comments.find(
			(comment) => comment.id === commentId && comment.videoId === revision.videoId,
		);
		if (!comment) return;
		linkedComment.current = commentId;
		onSeek(comment.timestampSeconds);
		document
			.querySelector(`[data-comment-id="${CSS.escape(commentId)}"]`)
			?.scrollIntoView({ block: "nearest" });
	}, [commentId, sequence.comments, revision.videoId, onSeek]);
	const comments = sequence.comments.filter((comment) => comment.videoId === revision.videoId);
	const actions: CommentActions = {
		seek: (seconds) => {
			onSeek(seconds);
			setStart(String(Math.floor(seconds * rate)));
			setEnd(String(Math.min(revision.durationFrames, Math.floor(seconds * rate) + 1)));
		},
		select: (id) => {
			const comment = comments.find((comment) => comment.id === id);
			if (comment) begin("discussion", comment);
		},
		copyLink: (comment) => {
			const url = new URL(window.location.href);
			url.searchParams.set("comment", comment.id);
			url.searchParams.set("revision", revision.id);
			void navigator.clipboard.writeText(url.href).catch(setError);
		},
		reply: (comment, reply) => {
			begin("discussion", comment);
			setText(reply);
		},
		edit: () => {},
		setResolved: () => {},
		remove: () => {},
	};
	return (
		<section className="flex h-full min-h-0 flex-col gap-4" aria-label="Project conversation">
			<div className="min-h-0 flex-1 space-y-4 overflow-y-auto">
				<div className="space-y-4" role="log" aria-label="Conversation history">
					{sequence.messages.length === 0 && (
						<p className="text-small text-muted-foreground">
							Discuss the cut, ask a read-only question, or request an edit. The host keeps working when you
							close this device.
						</p>
					)}
					{sequence.messages.map((message) => (
						<article key={message.id} className="space-y-2 rounded-lg bg-inset p-3">
							<div className="flex flex-wrap justify-between gap-2 text-mini text-muted-foreground">
								<span className="font-medium text-foreground">
									{message.agent ? "Kinema Agent" : message.author}
								</span>
								<span>
									{message.action === "edit"
										? "Edit request"
										: message.action === "ask"
											? "Ask"
											: "Discussion"}
								</span>
							</div>
							<p className="whitespace-pre-wrap break-words text-small">{message.text}</p>
							<div className="flex flex-wrap gap-2">
								<Button
									type="button"
									size="xs"
									variant="ghost"
									onClick={() => onRevision(message.resultRevisionId ?? message.revisionId)}
								>
									{message.resultRevisionId ? "View resulting cut" : "View original revision"}
								</Button>
								{message.requestId && (
									<Button
										type="button"
										size="xs"
										variant="ghost"
										onClick={() => {
											setFollowUp(message.requestId);
											setOrigin(message.origin);
											setStart("");
											setEnd("");
											if (message.resultRevisionId) onRevision(message.resultRevisionId);
											setText("");
											textarea.current?.focus();
										}}
									>
										Follow up
									</Button>
								)}
							</div>
						</article>
					))}
				</div>
				{comments.length > 0 && (
					<div className="space-y-1 border-t border-border pt-3">
						<h3 className="text-small font-medium">Review notes on {revision.name}</h3>
						<EditorCommentActionsContext.Provider
							value={{
								ask: (comment) => begin("ask", comment),
								requestEdit: owner ? (comment) => begin("edit", comment) : undefined,
							}}
						>
							{comments.map((comment) => (
								<CommentRow
									key={comment.id}
									comment={comment}
									isReply={!!comment.parentId}
									frameRate={rate}
									withHours={false}
									actions={actions}
									permissions={{ canResolve: false, canModify: () => false }}
									onReply={() => begin("discussion", comment)}
								/>
							))}
						</EditorCommentActionsContext.Provider>
					</div>
				)}
			</div>
			<form
				className="sticky bottom-0 space-y-3 border-t border-border bg-card pt-4"
				onSubmit={(event) => {
					event.preventDefault();
					setError(null);
					setSent(false);
					try {
						const range = parseEditorRange(start, end, revision.durationFrames);
						const body = {
							action: mode,
							text: text.trim(),
							expectedRevisionId: revision.id,
							annotation: annotation?.annotation,
							annotationFrame: annotation?.frame,
							range,
							origin,
							followUpRequestId: followUp,
						};
						const serialized = JSON.stringify(body);
						if (attempt.current?.body !== serialized)
							attempt.current = { body: serialized, key: crypto.randomUUID() };
						command.mutate(
							{
								path: `${editorPath("sequences", sequence.id)}/requests`,
								body: { ...body, idempotencyKey: attempt.current.key },
							},
							{
								onSuccess: () => {
									setText("");
									onClearAnnotation();
									setSent(true);
									attempt.current = null;
									setOrigin(undefined);
									setFollowUp(undefined);
								},
							},
						);
					} catch (error) {
						setError(error);
					}
				}}
			>
				<SegmentedControl<EditorAction>
					aria-label="Message intent"
					disabled={command.isPending}
					value={mode}
					onValueChange={setMode}
					stretch="full"
					options={[
						{ value: "discussion", label: "Discussion" },
						{ value: "ask", label: "Ask" },
						{ value: "edit", label: "Request edit", disabled: !owner },
					]}
				/>
				<p className="text-mini text-muted-foreground">
					{mode === "discussion"
						? "Discussion never starts inference or changes the cut."
						: mode === "ask"
							? "Ask is read-only: no importing footage or publishing edits."
							: "Request edit authorizes the host to validate and publish a new cut without another approval."}
				</p>
				<p className="text-mini text-muted-foreground">
					Target: {revision.name}
					{revision.id !== sequence.currentRevisionId
						? " · Older revision; the host will check for conflicts."
						: " · Current cut"}
				</p>
				{(origin || followUp) && (
					<div className="flex items-center justify-between gap-2 text-mini">
						<span>{origin ? "Reply in the original video thread" : "Follow-up request"}</span>
						<Button
							type="button"
							size="xs"
							variant="ghost"
							onClick={() => {
								setOrigin(undefined);
								setFollowUp(undefined);
							}}
						>
							Clear context
						</Button>
					</div>
				)}
				<div className="grid grid-cols-2 gap-2">
					<EditorField
						label="Start frame (inclusive)"
						type="number"
						min={0}
						step={1}
						value={start}
						onChange={(event) => setStart(event.target.value)}
					/>
					<EditorField
						label="End frame (exclusive)"
						type="number"
						min={1}
						max={revision.durationFrames}
						step={1}
						value={end}
						onChange={(event) => setEnd(event.target.value)}
					/>
				</div>
				<div className="flex flex-wrap gap-2">
					<Button size="xs" type="button" variant="ghost" onClick={() => setStart(String(frame))}>
						Set start at playhead
					</Button>
					<Button
						size="xs"
						type="button"
						variant="ghost"
						onClick={() => setEnd(String(Math.min(revision.durationFrames, frame + 1)))}
					>
						Set end at playhead
					</Button>
					<Button
						size="xs"
						type="button"
						variant="ghost"
						onClick={() => {
							setStart("");
							setEnd("");
						}}
					>
						Whole sequence
					</Button>
				</div>
				{annotation && (
					<div className="flex items-center justify-between gap-2 text-mini">
						<span>Drawing attached at frame {annotation.frame}</span>
						<Button type="button" size="xs" variant="ghost" onClick={onClearAnnotation}>
							Remove drawing
						</Button>
					</div>
				)}
				<Textarea
					ref={textarea}
					aria-label="Message"
					disabled={command.isPending}
					placeholder={
						mode === "edit" ? "Describe the change or let the agent choose the shots…" : "Write a message…"
					}
					value={text}
					onChange={(event) => setText(event.target.value)}
					rows={3}
					required={mode !== "discussion" || !annotation}
				/>
				{mode !== "discussion" && !modelReady && (
					<output className="text-small text-muted-foreground">
						Connect and verify the host model in Connections before invoking the agent.
					</output>
				)}
				<EditorError error={error || command.error} />
				{sent && (
					<output className="text-small text-muted-foreground">
						{mode === "discussion" ? "Discussion saved." : "Request accepted. Follow its progress in Jobs."}
					</output>
				)}
				<Button
					className="w-full"
					variant="primary"
					type="submit"
					disabled={
						(!text.trim() && (mode !== "discussion" || !annotation)) ||
						command.isPending ||
						(mode !== "discussion" && !modelReady)
					}
				>
					{command.isPending
						? "Sending…"
						: mode === "edit"
							? "Request edit"
							: mode === "ask"
								? "Ask the agent"
								: "Send discussion"}
				</Button>
			</form>
		</section>
	);
}
