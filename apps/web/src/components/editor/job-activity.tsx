import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import { Button } from "#/components/ui/button.tsx";
import { ApiRequestError } from "#/lib/api.ts";
import { commentsKey } from "#/lib/queries/comments.ts";
import {
	type EditorJob,
	type EditorSession,
	editorApi,
	editorKey,
	editorPath,
	useEditorCommand,
	useEditorSession,
} from "#/lib/queries/editor.ts";
import { isStandalone } from "#/lib/standalone.ts";
import { type EditorActivity, EditorActivitySchema } from "#shared/operations/editor.ts";
import { activeJob, activitySteps } from "./activity.ts";
import { EditorError } from "./editor-controls.tsx";

type ActivityProps = {
	session: EditorSession;
	playback?: string;
	retry?: ReactNode;
	commentVideoId?: string;
} & ({ job: EditorJob; jobId?: never } | { jobId: string; job?: never });

export function CommentJobActivity({ jobId, videoId }: { jobId: string; videoId: string }) {
	const enabled = isStandalone();
	const session = useEditorSession(enabled);
	if (!enabled || !session.data?.user) return null;
	return <JobActivity key={jobId} session={session.data} jobId={jobId} commentVideoId={videoId} />;
}

export function JobActivity({ session, job: initialJob, jobId, commentVideoId, ...props }: ActivityProps) {
	const client = useQueryClient();
	const id = jobId ?? initialJob.id;
	const current = useQuery({
		queryKey: [...editorKey(session), "job", id],
		queryFn: ({ signal }) => editorApi<EditorJob>(editorPath("jobs", id), { signal }),
		initialData: initialJob,
		enabled: !!session.user,
		refetchInterval: (query) => {
			if (query.state.error instanceof ApiRequestError && [401, 403, 404].includes(query.state.error.status))
				return false;
			return activeJob(query.state.data) || !query.state.data || query.state.error ? 1000 : false;
		},
		retry: false,
	});
	const job = current.data;
	useEffect(() => {
		if (!commentVideoId || !job?.state) return;
		void client.invalidateQueries({ queryKey: commentsKey(commentVideoId) });
	}, [commentVideoId, job?.state, client]);
	if (!session.user) return null;
	if (current.error instanceof ApiRequestError && [401, 403, 404].includes(current.error.status))
		return <p className="text-small text-muted-foreground">Activity unavailable.</p>;
	return (
		<div className="min-w-0" data-agent-job-id={id}>
			{current.isError && (
				<output className="block text-mini text-muted-foreground">
					Activity connection interrupted. Reconnecting…
				</output>
			)}
			{job ? (
				<JobActivityView key={job.id} session={session} job={job} {...props} />
			) : (
				<output className="block text-small text-muted-foreground">Loading agent activity…</output>
			)}
		</div>
	);
}

const stateLabel = { running: "Running", success: "Succeeded", error: "Failed", cancelled: "Cancelled" };

function JobActivityView({
	session,
	job,
	playback,
	retry,
}: {
	session: EditorSession;
	job: EditorJob;
	playback?: string;
	retry?: ReactNode;
}) {
	const running = activeJob(job);
	const [expanded, setExpanded] = useState(running);
	const [now, setNow] = useState(Date.now);
	const command = useEditorCommand(session);
	const path = editorPath("jobs", job.id);
	useEffect(() => {
		if (!running) command.reset();
	}, [running, command.reset]);
	const activity = useQuery({
		queryKey: [...editorKey(session), "activity", job.id, job.state],
		queryFn: async ({ signal }) =>
			EditorActivitySchema.parse(await editorApi<EditorActivity>(`${path}/activity`, { signal })),
		enabled: expanded || running,
		refetchInterval: running ? 1000 : false,
		retry: false,
	});
	useEffect(() => {
		if (!running) return;
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [running]);
	const last = activity.data?.events.at(-1);
	const elapsed = activity.data
		? Math.max(
				0,
				Math.floor(
					((running ? now : Date.parse(last?.at ?? activity.data.startedAt)) -
						Date.parse(activity.data.startedAt)) /
						1000,
				),
			)
		: 0;
	const stage = running
		? (last?.label ??
			(job.state === "rendering" ? "Rendering video" : job.state === "queued" ? "Queued" : "Working"))
		: job.state === "published"
			? job.artifactUrl
				? (playback ?? "Ready")
				: "Complete"
			: job.state === "awaiting_clarification"
				? "Needs input"
				: job.state === "cancelled"
					? "Cancelled"
					: "Failed";
	const steps = activitySteps(activity.data?.events ?? [], job.state);
	return (
		<section aria-label="Agent activity" className="min-w-0 text-small">
			<div className="flex flex-wrap items-center gap-2">
				<output aria-live="polite" className="min-w-0 flex-1 break-words font-medium">
					{stage}
					{stage === "Rendering video" && job.progress !== null && job.progress > 0
						? ` · ${Math.round(job.progress * 100)}%`
						: ""}
				</output>
				{activity.data && Number.isFinite(elapsed) && (
					<span className="text-mini tabular-nums text-muted-foreground">
						{Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, "0")}
					</span>
				)}
				<Button
					type="button"
					size="xs"
					variant="ghost"
					aria-expanded={expanded}
					onClick={() => setExpanded(!expanded)}
				>
					{expanded ? "Hide activity" : "Activity"}
				</Button>
				{session.user?.role === "owner" && job.canCancel && (
					<Button
						type="button"
						size="xs"
						variant="secondary"
						disabled={command.isPending || command.isSuccess}
						onClick={() => command.mutate({ path: `${path}/cancel`, body: {} })}
					>
						{command.isPending || command.isSuccess ? "Stopping…" : "Stop"}
					</Button>
				)}
				{job.canRetry && retry}
			</div>
			{expanded && (
				<div
					role="log"
					aria-live="off"
					aria-label="Steps and tools"
					className="mt-1 max-h-48 overflow-y-auto border-l border-border pl-2"
				>
					<p className="py-1 text-mini text-muted-foreground">Public progress and tool status only.</p>
					{activity.isPending && "Loading activity…"}
					{activity.isError && "Activity unavailable. Reconnect or reopen activity to retry."}
					{activity.data && !steps.length && "Waiting for activity…"}
					{steps.map((step) => (
						<details key={step.id} className="py-1" data-tool-state={step.state}>
							<summary className="cursor-pointer break-words">
								{step.label}
								{step.state && (
									<span className="ml-2 text-mini text-muted-foreground">{stateLabel[step.state]}</span>
								)}
							</summary>
							<div className="space-y-1 pl-3 text-mini text-muted-foreground">
								{step.tool && <p className="break-words">Tool: {step.tool}</p>}
								{step.updates.map((event) => (
									<p key={event.id} className="break-words">
										<time dateTime={event.at} className="mr-2 tabular-nums">
											{new Date(event.at).toLocaleTimeString([], { hour12: false })}
										</time>
										{event.label}
										{event.state ? ` · ${stateLabel[event.state]}` : ""}
									</p>
								))}
							</div>
						</details>
					))}
				</div>
			)}
			<EditorError error={command.error} />
		</section>
	);
}
