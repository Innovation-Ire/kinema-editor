import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import { Button } from "#/components/ui/button.tsx";
import {
	type EditorJob,
	type EditorSession,
	editorApi,
	editorKey,
	editorPath,
	useEditorCommand,
} from "#/lib/queries/editor.ts";
import type { EditorActivity } from "#shared/operations/editor.ts";
import { EditorError } from "./editor-controls.tsx";

export function activeJob(job?: EditorJob | null) {
	return (
		!!job && ["queued", "working", "searching", "inspecting", "downloading", "rendering"].includes(job.state)
	);
}

export function JobActivity({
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
	const activity = useQuery({
		queryKey: [...editorKey(session), "activity", job.id, running],
		queryFn: ({ signal }) => editorApi<EditorActivity>(`${path}/activity`, { signal }),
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
					? "Stopped"
					: "Failed";
	return (
		<section aria-label="Agent activity" className="min-w-0 text-small">
			<div className="flex items-center gap-2">
				<output className="min-w-0 flex-1 font-medium">
					{stage}
					{stage === "Rendering video" && job.progress !== null && job.progress > 0
						? ` · ${Math.round(job.progress * 100)}%`
						: ""}
				</output>
				{activity.data && (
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
					aria-label="Steps and tools"
					className="mt-1 max-h-36 overflow-y-auto border-l border-border pl-2"
				>
					{activity.isPending && "Loading activity…"}
					{activity.isError && "Activity unavailable"}
					{activity.data?.events
						.slice()
						.reverse()
						.map((event) => (
							<div key={event.id} className="flex items-baseline gap-2 py-1">
								<time className="shrink-0 text-mini tabular-nums text-muted-foreground" dateTime={event.at}>
									{new Date(event.at).toLocaleTimeString([], { hour12: false })}
								</time>
								<div>
									{event.label}
									{event.tool && <code className="ml-2 text-mini text-muted-foreground">{event.tool}</code>}
								</div>
							</div>
						))}
				</div>
			)}
			<EditorError error={command.error} />
		</section>
	);
}
