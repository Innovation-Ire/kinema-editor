import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { EditorError } from "#/components/editor/editor-controls.tsx";
import { activeJob, JobActivity } from "#/components/editor/job-activity.tsx";
import {
	type PlayerStore,
	type TimeSpan,
	usePlayerSelector,
} from "#/components/molecules/player/player-store.ts";
import { Button } from "#/components/ui/button.tsx";
import { Textarea } from "#/components/ui/textarea.tsx";
import { ToggleGroup, ToggleGroupItem } from "#/components/ui/toggle-group.tsx";
import { commentsKey } from "#/lib/queries/comments.ts";
import {
	type EditorAction,
	type EditorJob,
	editorApi,
	editorKey,
	editorPath,
	useEditorSession,
} from "#/lib/queries/editor.ts";
import { isStandalone } from "#/lib/standalone.ts";
import { type Comment, QUERY_KEYS, type Video } from "#shared/contract.ts";
import type { EditorReview } from "#shared/operations/editor.ts";
import { Timecode } from "./timecode.tsx";

export function useReviewAgent(
	video: Video,
	teamSlug: string,
	store: PlayerStore,
	selection: TimeSpan | null,
	seek: (s: number) => void,
	ready: boolean,
) {
	const client = useQueryClient();
	const playback = usePlayerSelector(store, (s) =>
		s.buffering ? "Buffering" : s.ready ? "Ready" : "Loading video",
	);
	const enabled = isStandalone() && ready && video.kind === "cut";
	const session = useEditorSession(enabled).data;
	const key = [...(session ? editorKey(session) : ["editor"]), "review", video.folderId, video.id];
	const review = useQuery({
		queryKey: key,
		queryFn: ({ signal }) =>
			editorApi<EditorReview | null>(
				`${editorPath("projects", video.folderId)}/review?video=${encodeURIComponent(video.id)}`,
				{ signal },
			),
		enabled: enabled && session?.user?.role === "owner",
		retry: false,
		refetchInterval: (q) => (activeJob(q.state.data?.job) ? 1000 : 15000),
	}).data;
	const [mode, setMode] = useState<EditorAction>("discussion");
	const [note, setNote] = useState<Comment>();
	const [text, setText] = useState("");
	const [anchor, setAnchor] = useState<TimeSpan>([0, 0]);
	const field = useRef<HTMLTextAreaElement>(null);
	const attempt = useRef<{ input: string; key: string } | null>(null);
	const job = review?.job;
	const busy = activeJob(job);
	const latest = review?.currentVideoId;
	useEffect(() => {
		if (!job?.id || !job.state) return;
		void client.invalidateQueries({ queryKey: commentsKey(video.id) });
		if (job.state === "published") void client.invalidateQueries({ queryKey: QUERY_KEYS.video(video.id) });
	}, [job?.id, job?.state, client, video.id]);
	const send = useMutation({
		mutationFn: async (retryId: string | null) => {
			if (!review || !session?.user) throw new Error("Open a published cut.");
			if (!review.model.verifiedAt) await editorApi("/model/verify", { session, body: {} });
			if (retryId)
				return editorApi<EditorJob>(`${editorPath("jobs", retryId)}/retry`, {
					session,
					body: { idempotencyKey: `retry:${retryId}` },
				});
			if (mode === "discussion") throw new Error("Choose Ask or Request edit.");
			const rate = review.frameRate.numerator / review.frameRate.denominator;
			const startFrame = Math.max(0, Math.min(review.durationFrames - 1, Math.floor(anchor[0] * rate)));
			const body = {
				action: mode,
				text: text.trim(),
				expectedRevisionId: review.revisionId,
				range: {
					startFrame,
					endFrame: Math.min(review.durationFrames, Math.max(startFrame + 1, Math.ceil(anchor[1] * rate))),
				},
				...(note
					? {
							origin: {
								videoId: video.id,
								commentId: note.id,
								parentId: note.parentId ?? note.id,
								revisionId: review.revisionId,
							},
						}
					: { reviewVideoId: video.id }),
			};
			const input = JSON.stringify(body);
			if (attempt.current?.input !== input) attempt.current = { input, key: crypto.randomUUID() };
			return editorApi<EditorJob>(`${editorPath("sequences", review.sequenceId)}/requests`, {
				session,
				body: { ...body, idempotencyKey: attempt.current.key },
			});
		},
		onSuccess: async (result, retryId) => {
			await client.cancelQueries({ queryKey: key });
			client.setQueryData<EditorReview | null>(key, (old) => (old ? { ...old, job: result } : old));
			void client.invalidateQueries({ queryKey: key });
			if (retryId) return;
			setNote(undefined);
			setText("");
			setMode("discussion");
			attempt.current = null;
		},
	});
	if (!enabled || !review || session?.user?.role !== "owner") return null;
	const current = latest === video.id;
	const begin = (action: EditorAction, comment?: Comment) => {
		if (send.isPending) return;
		send.reset();
		setMode(action);
		if (action === "discussion") return;
		if (comment) {
			seek(comment.timestampSeconds);
			setAnchor([
				comment.range?.start ?? comment.timestampSeconds,
				comment.range?.end ?? comment.timestampSeconds,
			]);
			setNote(comment);
			setText(comment.text);
		} else if (!note) {
			const seconds = store.get().currentTime;
			setAnchor(selection ?? [seconds, seconds]);
		}
		requestAnimationFrame(() => field.current?.focus());
	};
	const clear = () => {
		setNote(undefined);
		setText("");
		setMode("discussion");
		send.reset();
	};
	return {
		actions:
			busy || send.isPending
				? null
				: {
						ask: (c: Comment) => begin("ask", c),
						requestEdit: current ? (c: Comment) => begin("edit", c) : undefined,
					},
		writing: mode !== "discussion",
		controls: (
			<div className="flex flex-col gap-2">
				{!current && latest && (
					<Button
						size="sm"
						variant="secondary"
						render={<Link to="/t/$teamSlug/v/$videoId" params={{ teamSlug, videoId: latest }} />}
					>
						Open latest cut
					</Button>
				)}
				{job ? (
					<JobActivity
						key={job.id}
						session={session}
						job={job}
						playback={current ? playback : undefined}
						retry={
							current &&
							mode === "discussion" && (
								<Button
									type="button"
									size="xs"
									variant="secondary"
									disabled={send.isPending}
									onClick={() => send.mutate(job.id)}
								>
									{send.isPending ? "Retrying…" : "Retry"}
								</Button>
							)
						}
					/>
				) : (
					<output className="text-small">{playback}</output>
				)}
				{!busy && job?.message && <output className="text-small">{job.message}</output>}
				<ToggleGroup<EditorAction>
					aria-label="Message intent"
					underline
					size="md"
					value={[mode]}
					disabled={send.isPending}
					onValueChange={(values) => {
						const action = values.find((v) => v !== mode);
						if (action) begin(action);
					}}
				>
					<ToggleGroupItem<EditorAction> value="discussion">Comment</ToggleGroupItem>
					<ToggleGroupItem<EditorAction> value="ask" disabled={!!busy}>
						Ask
					</ToggleGroupItem>
					{current && (
						<ToggleGroupItem<EditorAction> value="edit" disabled={!!busy}>
							Request edit
						</ToggleGroupItem>
					)}
				</ToggleGroup>
				{mode !== "discussion" &&
					(review.model.status !== "connected" || !review.model.backgroundAuthorized ? (
						<Button
							size="sm"
							variant="secondary"
							render={<Link to="/t/$teamSlug/settings/connections" params={{ teamSlug }} />}
						>
							Connect ChatGPT and enable background work
						</Button>
					) : (
						<form
							className="flex flex-col gap-2"
							onSubmit={(event) => {
								event.preventDefault();
								if (!busy && !send.isPending && text.trim() && (current || mode === "ask")) send.mutate(null);
							}}
						>
							<Textarea
								ref={field}
								rows={3}
								maxLength={10000}
								disabled={send.isPending}
								aria-label="Message to Kinema Agent"
								value={text}
								onChange={(event) => setText(event.target.value)}
								placeholder={mode === "ask" ? "Ask about this cut…" : "Describe your edit…"}
							/>
							<div className="flex items-center gap-2">
								<Button type="button" size="xs" variant="ghost" onClick={() => seek(anchor[0])}>
									<Timecode seconds={anchor[0]} frameRate={video.frameRate} withHours={false} />
									{anchor[1] > anchor[0] && (
										<>
											–<Timecode seconds={anchor[1]} frameRate={video.frameRate} withHours={false} />
										</>
									)}
								</Button>
								<Button
									type="button"
									className="ml-auto"
									size="sm"
									variant="ghost"
									disabled={send.isPending}
									onClick={clear}
								>
									Cancel
								</Button>
								<Button
									type="submit"
									size="sm"
									disabled={!!busy || send.isPending || !text.trim() || (!current && mode === "edit")}
								>
									{send.isPending ? "Sending…" : mode === "ask" ? "Ask agent" : "Request edit"}
								</Button>
							</div>
						</form>
					))}
				<EditorError error={send.error} />
			</div>
		),
	};
}
