import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { DriveDialog, ProjectDrive } from "#/components/editor/project-drive.tsx";
import { SegmentedControl } from "#/components/kit/segmented-control.tsx";
import { Button } from "#/components/ui/button.tsx";
import {
	type EditorCompare,
	type EditorSequence,
	type EditorSession,
	editorPath,
	useEditorCommand,
	useEditorProjects,
	useEditorSequence,
	useEditorSession,
} from "#/lib/queries/editor.ts";
import { isStandalone } from "#/lib/standalone.ts";
import type { Annotation } from "#shared/annotations.ts";
import { EditorAccess } from "./editor-access.tsx";
import { ModelConnection } from "./editor-connections.tsx";
import { EditorError, EditorField, EditorSelect } from "./editor-controls.tsx";
import { EditorConversation } from "./editor-conversation.tsx";
import { EditorExport } from "./editor-export.tsx";
import { EditorPlayer } from "./editor-player.tsx";
import { EditorSources } from "./editor-sources.tsx";

export type EditorSearch = { sequence?: string; revision?: string; comment?: string };
export function EditorPage({
	search,
	onNavigate,
}: {
	search: EditorSearch;
	onNavigate: (search: EditorSearch) => void;
}) {
	const session = useEditorSession();
	if (session.isError)
		return (
			<main className="space-y-4 p-page-gutter">
				<h1 className="text-title2 font-semibold">Host unavailable</h1>
				<EditorError error={session.error} />
				<Button type="button" onClick={() => void session.refetch()}>
					Reconnect
				</Button>
			</main>
		);
	if (!session.data)
		return (
			<main className="p-page-gutter">
				<output>Connecting to Kinema host…</output>
			</main>
		);
	if (!session.data.user) return <EditorAccess session={session.data} />;
	return (
		<EditorWorkspace
			key={`${session.data.hostId}:${session.data.user.id}`}
			session={session.data}
			search={search}
			onNavigate={onNavigate}
		/>
	);
}
function EditorWorkspace({
	session,
	search,
	onNavigate,
}: {
	session: EditorSession;
	search: EditorSearch;
	onNavigate: (search: EditorSearch) => void;
}) {
	const client = useQueryClient();
	const projects = useEditorProjects(session);
	const sequence = useEditorSequence(session, search.sequence ?? "");
	const command = useEditorCommand<{ id: string }>(session);
	const [projectName, setProjectName] = useState("");
	const [projectId, setProjectId] = useState("");
	const [devices, setDevices] = useState(false);
	const owner = session.user?.role === "owner";
	const projectList = projects.data?.projects ?? [];
	const selectedProject = projectId || projectList[0]?.id || "";
	return (
		<main className="flex h-dvh flex-col bg-background p-2 text-foreground md:p-4">
			<div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl bg-card">
				<header className="flex min-h-12 flex-wrap items-center justify-between gap-2 border-b border-border px-page-gutter-phone py-2 md:px-page-gutter">
					<div className="flex min-w-0 items-center gap-2">
						<Button type="button" size="sm" variant="ghost" onClick={() => onNavigate({})}>
							Kinema Editor
						</Button>
						{sequence.data && <h1 className="truncate text-regular font-semibold">{sequence.data.name}</h1>}
					</div>
					<div className="flex gap-2">
						<Button type="button" size="sm" onClick={() => setDevices((value) => !value)}>
							Devices
						</Button>
						<Button
							type="button"
							size="sm"
							disabled={command.isPending}
							onClick={() =>
								command.mutate(
									{ path: "/sign-out", body: {} },
									{ onSuccess: () => client.removeQueries({ queryKey: ["editor"] }) },
								)
							}
						>
							Sign out
						</Button>
					</div>
				</header>
				<EditorError error={command.error} />
				{devices && (
					<section className="space-y-3 border-b border-border p-page-gutter">
						<h2 className="text-regular font-semibold">Signed-in devices</h2>
						<p className="text-small text-muted-foreground">
							Revoking a device stops its access, not jobs already running on the host.
						</p>
						{session.devices.map((device) => (
							<div key={device.id} className="flex items-center justify-between gap-3 text-small">
								<span>
									{device.name}
									{device.current ? " · This device" : ""} · {new Date(device.lastSeenAt).toLocaleString()}
								</span>
								{owner && !device.current && (
									<Button
										type="button"
										size="xs"
										disabled={command.isPending}
										onClick={() =>
											command.mutate({ path: `${editorPath("devices", device.id)}/revoke`, body: {} })
										}
									>
										Revoke device
									</Button>
								)}
							</div>
						))}
					</section>
				)}
				{!search.sequence ? (
					<div className="space-y-6 overflow-y-auto p-page-gutter-phone md:p-page-gutter">
						<h1 className="text-regular font-semibold">Projects</h1>
						<EditorError error={projects.error} />
						{projects.isPending && <output>Loading projects…</output>}
						<div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
							{projectList.map((project) => (
								<section key={project.id} className="space-y-3 rounded-lg bg-inset p-4">
									<h2 className="text-regular font-semibold">{project.name}</h2>
									{project.sequences.length === 0 && (
										<p className="text-small text-muted-foreground">No sequences yet.</p>
									)}
									{project.sequences.map((sequence) => (
										<Button
											type="button"
											key={sequence.id}
											className="w-full justify-start"
											variant="ghost"
											onClick={() => onNavigate({ sequence: sequence.id })}
										>
											{sequence.name}
										</Button>
									))}
								</section>
							))}
						</div>
						{owner && (
							<div className="grid max-w-(--content-reading) gap-6 md:grid-cols-2">
								<form
									className="space-y-3"
									onSubmit={(event) => {
										event.preventDefault();
										command.mutate(
											{ path: "/projects", body: { name: projectName.trim() } },
											{ onSuccess: () => setProjectName("") },
										);
									}}
								>
									<EditorField
										label="New project name"
										required
										value={projectName}
										onChange={(event) => setProjectName(event.target.value)}
									/>
									<Button type="submit" disabled={!projectName.trim() || command.isPending}>
										Create project
									</Button>
								</form>
								{projectList.length > 0 && (
									<div className="space-y-4">
										<EditorSelect
											label="Project sources"
											value={selectedProject}
											options={projectList.map((project) => ({ value: project.id, label: project.name }))}
											onChange={setProjectId}
										/>
										{isStandalone() && <DriveDialog projectId={selectedProject} />}
										<EditorSources
											key={selectedProject}
											session={session}
											projectId={selectedProject}
											onCreated={(id) => onNavigate({ sequence: id })}
										/>
									</div>
								)}
							</div>
						)}
					</div>
				) : !sequence.data ? (
					<div className="space-y-3 p-page-gutter">
						<EditorError error={sequence.error} />
						{sequence.isPending ? (
							<output>Loading sequence…</output>
						) : (
							<Button type="button" onClick={() => void sequence.refetch()}>
								Retry sequence
							</Button>
						)}
					</div>
				) : (
					<EditorSequenceView
						key={sequence.data.id}
						session={session}
						sequence={sequence.data}
						revisionId={search.revision}
						commentId={search.comment}
						onRevision={(id) => onNavigate({ ...search, revision: id })}
						error={sequence.error}
					/>
				)}
			</div>
		</main>
	);
}
function EditorSequenceView({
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
}) {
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
	const revision = sequence.revisions.find((value) => value.id === (revisionId ?? initialRevisionId));
	const other = sequence.revisions.find((value) => value.id === compare);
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
				<span className="pb-2 text-mini text-muted-foreground">
					{sequence.jobs.filter((job) => job.canCancel).length} active jobs · Host keeps working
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
								<p className="text-small text-muted-foreground">
									Restore saves this cut as a new revision. Existing history and discussion stay intact.
								</p>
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
							{ value: "connections", label: "Connections" },
						]}
					/>
					<div hidden={tab !== "conversation"} className="min-h-0 flex-1">
						<EditorConversation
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
					{tab === "connections" && (
						<div className="space-y-6 overflow-y-auto">
							<ModelConnection session={session} model={sequence.model} />
							{session.user?.role === "owner" && (
								<section className="space-y-3 border-t border-border pt-4">
									<h2 className="text-regular font-semibold">Google Drive footage</h2>
									<ProjectDrive session={session} projectId={sequence.projectId} />
								</section>
							)}
						</div>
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
			{sequence.jobs.length === 0 && (
				<p className="text-small text-muted-foreground">
					No jobs yet. Requests and exports appear here and survive device disconnects.
				</p>
			)}
			{sequence.jobs.map((job) => (
				<article key={job.id} className="space-y-2 rounded-lg bg-inset p-3">
					<p className="text-small font-medium">
						{job.state.replaceAll("_", " ")}
						{job.progress !== null ? ` · ${Math.round(job.progress * 100)}%` : ""}
					</p>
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
						{session.user?.role === "owner" && job.canCancel && (
							<Button
								type="button"
								size="xs"
								disabled={command.isPending}
								onClick={() => command.mutate({ path: `${editorPath("jobs", job.id)}/cancel`, body: {} })}
							>
								Cancel job
							</Button>
						)}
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
