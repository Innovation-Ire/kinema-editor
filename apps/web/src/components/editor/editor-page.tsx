import { Link, Navigate, useNavigate } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { FilmStripIcon, PlusIcon } from "#/components/icons/icons.tsx";
import { SegmentedControl } from "#/components/kit/segmented-control.tsx";
import { PageBody } from "#/components/molecules/page-body.tsx";
import { PageHeader } from "#/components/molecules/page-header.tsx";
import { CreateFolderDialog } from "#/components/shell/folder-dialogs.tsx";
import { projectPath, teamPath } from "#/components/shell/paths.ts";
import { PageError } from "#/components/shell/route-states.tsx";
import { Button } from "#/components/ui/button.tsx";
import {
	type EditorCompare,
	type EditorSearch,
	type EditorSequence,
	type EditorSession,
	editorPath,
	useEditorCommand,
	useEditorProjects,
	useEditorSequence,
	useEditorSession,
} from "#/lib/queries/editor.ts";
import { useDocumentTitle } from "#/lib/use-document-title.ts";
import type { Annotation } from "#shared/annotations.ts";
import { messageJobId } from "./activity.ts";
import { EditorError, EditorSelect } from "./editor-controls.tsx";
import { EditorConversation } from "./editor-conversation.tsx";
import { EditorExport } from "./editor-export.tsx";
import { EditorPlayer } from "./editor-player.tsx";
import { EditorSources } from "./editor-sources.tsx";
import { JobActivity } from "./job-activity.tsx";

export function EditorPage({
	teamSlug,
	search,
	onNavigate,
}: {
	teamSlug: string;
	search: EditorSearch;
	onNavigate: (search: EditorSearch) => void;
}) {
	const session = useEditorSession();
	if (session.error) return <PageError error={session.error} onRetry={() => void session.refetch()} />;
	if (!session.data) return <PageHeader title="Editor" />;
	if (!session.data.user) return <Navigate to="/editor" search={search} replace />;
	return (
		<EditorWorkspace
			key={session.data.user.id}
			teamSlug={teamSlug}
			session={session.data}
			search={search}
			onNavigate={onNavigate}
		/>
	);
}

function EditorWorkspace({
	teamSlug,
	session,
	search,
	onNavigate,
}: {
	teamSlug: string;
	session: EditorSession;
	search: EditorSearch;
	onNavigate: (search: EditorSearch) => void;
}) {
	const projects = useEditorProjects(session);
	const sequence = useEditorSequence(session, search.sequence ?? "");
	const [creating, setCreating] = useState(false);
	const owner = session.user?.role === "owner";
	const folders = projects.data?.projects ?? [];
	const projectId = sequence.data?.projectId ?? search.project;
	const project = projectId ? folders.find((item) => item.id === projectId) : folders[0];
	useDocumentTitle(sequence.data?.name ?? "Editor");
	if (search.sequence)
		return (
			<>
				<PageHeader
					title={sequence.data?.name}
					crumbs={[
						{ label: "Editor", to: `${teamPath(teamSlug)}/editor` },
						...(project ? [{ label: project.name, to: projectPath(teamSlug, project.id) }] : []),
					]}
				/>
				{sequence.data ? (
					<EditorSequenceView
						key={sequence.data.id}
						teamSlug={teamSlug}
						session={session}
						sequence={sequence.data}
						revisionId={search.revision}
						commentId={search.comment}
						onRevision={(id) => onNavigate({ ...search, revision: id })}
						error={sequence.error}
					/>
				) : sequence.error ? (
					<PageError error={sequence.error} onRetry={() => void sequence.refetch()} />
				) : (
					<output className="p-page-gutter">Loading sequence…</output>
				)}
			</>
		);
	return (
		<>
			<PageHeader
				title="Editor"
				actions={
					owner && (
						<Button size="sm" variant="secondary" onClick={() => setCreating(true)}>
							<PlusIcon />
							New folder
						</Button>
					)
				}
			/>
			<PageBody width="reading" className="gap-6">
				{projects.error ? (
					<PageError error={projects.error} onRetry={() => void projects.refetch()} />
				) : projects.isPending ? (
					<output>Loading folders…</output>
				) : folders.length === 0 ? (
					<p className="text-small text-muted-foreground">Create a folder to start editing.</p>
				) : (
					<>
						<EditorSelect
							label="Folder"
							value={project?.id ?? ""}
							options={folders.map((folder) => ({ value: folder.id, label: folder.name }))}
							onChange={(id) => onNavigate({ project: id })}
						/>
						{!project && !projects.isFetching && <p role="alert">Choose an available folder.</p>}
						{project && project.sequences.length > 0 && (
							<section className="space-y-2">
								<h2 className="text-regular font-semibold">Sequences</h2>
								{project.sequences.map((item) => (
									<Button
										key={item.id}
										variant="ghost"
										className="w-full justify-start"
										render={
											<Link
												to="/t/$teamSlug/editor"
												params={{ teamSlug }}
												search={{ project: project.id, sequence: item.id }}
											/>
										}
									>
										<FilmStripIcon />
										{item.name}
									</Button>
								))}
							</section>
						)}
						{owner && project && (
							<EditorSources
								key={project.id}
								session={session}
								projectId={project.id}
								onCreated={(id) => onNavigate({ project: project.id, sequence: id })}
							/>
						)}
					</>
				)}
			</PageBody>
			{creating && (
				<CreateFolderDialog
					parentId={null}
					open
					onOpenChange={setCreating}
					onCreated={(folder) => onNavigate({ project: folder.id })}
				/>
			)}
		</>
	);
}

function EditorSequenceView({
	teamSlug,
	session,
	sequence,
	revisionId,
	commentId,
	onRevision,
	error,
}: {
	session: EditorSession;
	sequence: EditorSequence;
	revisionId?: string;
	commentId?: string;
	onRevision: (id: string) => void;
	error: unknown;
	teamSlug: string;
}) {
	const navigate = useNavigate();
	const [tab, setTab] = useState("conversation");
	const [initialRevisionId] = useState(revisionId ?? sequence.currentRevisionId);
	const [frame, setFrame] = useState(0);
	const [drawingReset, setDrawingReset] = useState(0);
	const [drawing, setDrawing] = useState<{
		annotation: Annotation;
		frame: number;
		revisionId: string;
	} | null>(null);
	const [seekRequest, setSeekRequest] = useState<{ seconds: number; nonce: number }>();
	const [compare, setCompare] = useState("");
	const [comparison, setComparison] = useState<EditorCompare | null>(null);
	const command = useEditorCommand<EditorCompare>(session);
	const restoreKey = useRef<{ target: string; key: string } | null>(null);
	const revision = sequence.revisions.find(
		(value) => value.id === (revisionId ?? (initialRevisionId || sequence.currentRevisionId)),
	);
	const other = sequence.revisions.find((value) => value.id === compare);
	if (!revision && !sequence.revisions.length && sequence.jobs.length)
		return (
			<section className="mx-auto w-full max-w-xl space-y-4 p-page-gutter">
				{sequence.messages.map((message) => {
					const jobId = messageJobId(message, sequence.jobs);
					return (
						<article key={message.id} className="space-y-2 rounded-lg bg-inset p-3">
							<p className="text-small font-medium">{message.agent ? "Kinema Agent" : message.author}</p>
							<p className="whitespace-pre-wrap break-words text-small">{message.text}</p>
							{jobId && <JobActivity key={jobId} jobId={jobId} session={session} />}
						</article>
					);
				})}
				{sequence.jobs
					.filter(
						(job) => !sequence.messages.some((message) => messageJobId(message, sequence.jobs) === job.id),
					)
					.map((job) => (
						<JobActivity key={job.id} job={job} session={session} />
					))}
				<EditorError error={error} />
			</section>
		);
	if (!initialRevisionId && !revisionId && revision?.videoId)
		return <Navigate to="/t/$teamSlug/v/$videoId" params={{ teamSlug, videoId: revision.videoId }} replace />;
	if (!revision)
		return (
			<p role="alert" className="p-page-gutter">
				This revision is unavailable.{" "}
				<Button type="button" onClick={() => onRevision(sequence.currentRevisionId)}>
					Open current cut
				</Button>
			</p>
		);
	const changeRevision = (id: string) => {
		setComparison(null);
		setFrame(0);
		setSeekRequest(undefined);
		onRevision(id);
	};
	return (
		<>
			<div className="flex flex-wrap items-end gap-3 border-b border-border px-page-gutter-phone py-3 md:px-page-gutter">
				<div className="min-w-0 flex-1">
					<EditorSelect
						label="Saved revision"
						value={revision.id}
						onChange={changeRevision}
						options={sequence.revisions.map((value) => ({
							value: value.id,
							label: `${value.name}${value.id === sequence.currentRevisionId ? " · Current cut" : ""}`,
						}))}
					/>
				</div>
				{revision.videoId && (
					<Button
						size="sm"
						variant="secondary"
						render={<Link to="/t/$teamSlug/v/$videoId" params={{ teamSlug, videoId: revision.videoId }} />}
					>
						Open video
					</Button>
				)}
				<span className="pb-2 text-mini text-muted-foreground">
					{sequence.jobs.filter((job) => job.canCancel).length} active jobs
				</span>
			</div>
			<EditorError error={error} />
			<div className="grid min-h-0 flex-1 overflow-y-auto lg:overflow-hidden lg:grid-cols-[minmax(0,1fr)_var(--panel-side-width)]">
				<div className="min-w-0 space-y-4 p-page-gutter-phone md:p-page-gutter lg:overflow-y-auto">
					<EditorPlayer
						key={revision.id}
						revision={revision}
						onFrame={setFrame}
						seekRequest={seekRequest}
						annotation={drawing?.revisionId === revision.id ? drawing.annotation : null}
						annotationFrame={drawing?.revisionId === revision.id ? drawing.frame : undefined}
						drawingReset={drawingReset}
						onAnnotation={(annotation, frame) =>
							setDrawing(annotation ? { annotation, frame, revisionId: revision.id } : null)
						}
					/>
					<p className="text-small text-muted-foreground">{revision.summary}</p>
					<section className="space-y-3" aria-label="Revision comparison">
						<EditorSelect
							label="Compare with"
							value={compare}
							onChange={(value) => {
								setCompare(value);
								setComparison(null);
							}}
							options={[
								{ value: "", label: "Choose a saved revision" },
								...sequence.revisions
									.filter((value) => value.id !== revision.id)
									.map((value) => ({ value: value.id, label: value.name })),
							]}
						/>
						{other && (
							<>
								<EditorPlayer key={other.id} revision={other} />
								<Button
									type="button"
									disabled={command.isPending}
									onClick={() =>
										command.mutate(
											{
												path: `${editorPath("sequences", sequence.id)}/compare`,
												body: { fromRevisionId: other.id, toRevisionId: revision.id },
											},
											{ onSuccess: setComparison },
										)
									}
								>
									Compare changes
								</Button>
							</>
						)}
						{comparison &&
							comparison.toRevisionId === revision.id &&
							comparison.fromRevisionId === compare && (
								<ul className="list-inside list-disc space-y-1 text-small">
									{comparison.changes.map((change) => (
										<li key={change}>{change}</li>
									))}
								</ul>
							)}
						{session.user?.role === "owner" && revision.id !== sequence.currentRevisionId && (
							<div className="space-y-2">
								<p className="text-small text-muted-foreground">Restoring creates a new revision.</p>
								<Button
									type="button"
									disabled={command.isPending}
									onClick={() => {
										const target = `${revision.id}:${sequence.currentRevisionId}`;
										if (restoreKey.current?.target !== target)
											restoreKey.current = { target, key: crypto.randomUUID() };
										command.mutate({
											path: `${editorPath("sequences", sequence.id)}/restore`,
											body: {
												revisionId: revision.id,
												expectedRevisionId: sequence.currentRevisionId,
												idempotencyKey: restoreKey.current.key,
											},
										});
									}}
								>
									Restore this revision
								</Button>
							</div>
						)}
						<EditorError error={command.error} />
					</section>
				</div>
				<aside className="flex min-h-0 min-w-0 flex-col gap-4 overflow-y-auto border-t border-border p-4 lg:border-t-0 lg:border-l">
					<SegmentedControl
						aria-label="Editor panel"
						value={tab}
						onValueChange={setTab}
						stretch="full"
						options={[
							{ value: "conversation", label: "Chat" },
							{ value: "jobs", label: "Jobs" },
							{ value: "export", label: "Export" },
						]}
					/>
					<div hidden={tab !== "conversation"} className="min-h-0 flex-1">
						<EditorConversation
							onConnections={() =>
								void navigate({ to: "/t/$teamSlug/settings/connections", params: { teamSlug } })
							}
							session={session}
							sequence={sequence}
							revision={revision}
							frame={frame}
							onRevision={changeRevision}
							annotation={drawing?.revisionId === revision.id ? drawing : null}
							onClearAnnotation={() => {
								setDrawing(null);
								setDrawingReset((value) => value + 1);
							}}
							commentId={commentId}
							onSeek={(seconds) => setSeekRequest({ seconds, nonce: Date.now() })}
						/>
					</div>
					{tab === "jobs" && <EditorJobs session={session} sequence={sequence} onRevision={changeRevision} />}
					{tab === "export" && (
						<EditorExport key={revision.id} session={session} sequenceId={sequence.id} revision={revision} />
					)}
				</aside>
			</div>
		</>
	);
}
function EditorJobs({
	session,
	sequence,
	onRevision,
}: {
	session: EditorSession;
	sequence: EditorSequence;
	onRevision: (id: string) => void;
}) {
	const command = useEditorCommand(session);
	return (
		<section className="space-y-3" aria-label="Durable jobs">
			<h2 className="text-regular font-semibold">Jobs</h2>
			{sequence.jobs.length === 0 && <p className="text-small text-muted-foreground">No jobs yet.</p>}
			{sequence.jobs.map((job) => (
				<article key={job.id} className="space-y-2 rounded-lg bg-inset p-3">
					<JobActivity session={session} job={job} />
					{job.message && <p className="text-small text-muted-foreground">{job.message}</p>}
					<div className="flex flex-wrap gap-2">
						<Button
							type="button"
							size="xs"
							variant="ghost"
							onClick={() => onRevision(job.resultRevisionId ?? job.revisionId)}
						>
							View revision
						</Button>
						{session.user?.role === "owner" && job.canRetry && (
							<Button
								type="button"
								size="xs"
								disabled={command.isPending}
								onClick={() =>
									command.mutate({
										path: `${editorPath("jobs", job.id)}/retry`,
										body: { idempotencyKey: `retry:${job.id}` },
									})
								}
							>
								Retry job
							</Button>
						)}
						{job.artifactUrl && (
							<Button
								type="button"
								size="xs"
								render={
									<a href={job.artifactUrl} download>
										Download artifact
									</a>
								}
							>
								Download artifact
							</Button>
						)}
					</div>
				</article>
			))}
			<EditorError error={command.error} />
		</section>
	);
}
