import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { SheetDialogBody, SheetDialogContent, SheetDialogHeader } from "#/components/kit/sheet-dialog.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Dialog, DialogClose, DialogTrigger } from "#/components/ui/dialog.tsx";
import {
	driveFolderId,
	type EditorAuthorization,
	type EditorDrive,
	type EditorSession,
	editorApi,
	editorKey,
	editorPath,
	useEditorCommand,
	useEditorProjects,
	useEditorSession,
} from "#/lib/queries/editor.ts";
import { EditorCheck, EditorError, EditorField, EditorSelect, editorBytes } from "./editor-controls.tsx";

export function DriveDialog({ projectId }: { projectId?: string }) {
	return (
		<Dialog>
			<DialogTrigger render={<Button size="sm" variant="secondary" />}>Connect Google Drive</DialogTrigger>
			<SheetDialogContent className="rounded-xl shadow-none">
				<SheetDialogHeader title="Google Drive" />
				<SheetDialogBody>
					<DriveDestination projectId={projectId} />
					<DialogClose render={<Button className="self-end" />}>Close</DialogClose>
				</SheetDialogBody>
			</SheetDialogContent>
		</Dialog>
	);
}

function DriveDestination({ projectId }: { projectId?: string }) {
	const session = useEditorSession();
	if (session.error) return <EditorError error={session.error} />;
	if (!session.data) return <output>Loading session…</output>;
	if (session.data.user?.role !== "owner") return <p>Only the host owner can link Google Drive.</p>;
	return <DriveProjects session={session.data} initialId={projectId} />;
}

export function DriveProjects({ session, initialId }: { session: EditorSession; initialId?: string }) {
	const projects = useEditorProjects(session);
	const [selected, setSelected] = useState(initialId);
	if (projects.error) return <EditorError error={projects.error} />;
	if (!projects.data) return <output>Loading folders…</output>;
	const options = projects.data.projects;
	const projectId = selected ?? options[0]?.id;
	if (!projectId) return <p>Create a Kinema folder first, then link it to Google Drive.</p>;
	return (
		<>
			<EditorSelect
				label="Kinema folder"
				value={projectId}
				options={options.map(({ id, name }) => ({ value: id, label: name }))}
				onChange={setSelected}
			/>
			<ProjectDrive key={projectId} session={session} projectId={projectId} />
		</>
	);
}

type DriveStatus = EditorDrive & { configured: boolean; signedIn: boolean; browserSignIn: boolean };
type DriveFolder = { id: string; name: string; parentId?: string };

function DriveFolders({
	session,
	base,
	selected,
	onSelect,
}: {
	session: EditorSession;
	base: string;
	selected?: string;
	onSelect: (value: string) => void;
}) {
	const [filter, setFilter] = useState("");
	const folders = useQuery({
		queryKey: [...editorKey(session), "drive-folders", base],
		queryFn: async ({ signal }) => {
			const found = new Map<string, DriveFolder>();
			const tokens = new Set<string>();
			let incomplete = false;
			let pageToken: string | undefined;
			do {
				const page = await editorApi<{ folders: DriveFolder[]; nextPageToken?: string; incomplete: boolean }>(
					`${base}/drive/folders${pageToken ? `?pageToken=${encodeURIComponent(pageToken)}` : ""}`,
					{ signal },
				);
				for (const folder of page.folders) found.set(folder.id, folder);
				incomplete ||= page.incomplete;
				pageToken = page.nextPageToken;
				if (pageToken && tokens.has(pageToken))
					throw new Error("Google Drive repeated a page. Refresh the folder list.");
				if (pageToken) tokens.add(pageToken);
			} while (pageToken);
			return { items: [...found.values()], incomplete };
		},
		gcTime: 0,
		retry: false,
		refetchOnWindowFocus: false,
	});
	const options = useMemo(() => {
		const items = folders.data?.items ?? [];
		const names = new Map(items.map((item) => [item.id, item.name]));
		return items.map((item) => {
			const parent = item.parentId && names.get(item.parentId);
			return { value: item.id, label: parent ? `${parent} / ${item.name}` : item.name };
		});
	}, [folders.data]);
	const matches = options.filter((option) =>
		option.label.toLowerCase().includes(filter.trim().toLowerCase()),
	);
	return (
		<div className="space-y-2">
			<div className="flex items-center justify-between gap-2">
				<h3 className="text-small font-semibold">Google Drive folders</h3>
				<Button
					type="button"
					size="sm"
					variant="ghost"
					disabled={folders.isFetching}
					onClick={() => void folders.refetch()}
				>
					Refresh
				</Button>
			</div>
			{folders.isPending && <output>Loading folders…</output>}
			<EditorError error={folders.error} />
			{folders.data?.incomplete && (
				<p role="alert" className="text-small">
					Google returned a partial list. Refresh or paste a folder link below.
				</p>
			)}
			{folders.data && (
				<>
					<EditorField
						label="Search folders"
						type="search"
						maxLength={256}
						value={filter}
						onChange={(event) => setFilter(event.target.value)}
					/>
					<div className="flex max-h-56 flex-col gap-1 overflow-y-auto rounded-md border border-border p-1">
						{matches.map((option) => (
							<Button
								key={option.value}
								type="button"
								variant={selected === option.value ? "secondary" : "ghost"}
								aria-pressed={selected === option.value}
								className="shrink-0 justify-start"
								onClick={() => onSelect(option.value)}
							>
								<span className="truncate">{option.label}</span>
							</Button>
						))}
						{!matches.length && (
							<p className="p-2 text-small text-muted-foreground">
								{filter ? "No matching folders." : "No folders found."}
							</p>
						)}
					</div>
				</>
			)}
		</div>
	);
}

export function ProjectDrive({ session, projectId }: { session: EditorSession; projectId: string }) {
	const base = editorPath("projects", projectId);
	const [waitingUntil, setWaitingUntil] = useState(0);
	const drive = useQuery({
		queryKey: [...editorKey(session), "drive", projectId],
		queryFn: ({ signal }) => editorApi<DriveStatus>(`${base}/drive`, { signal }),
		refetchInterval: (query) => (!query.state.data?.signedIn && Date.now() < waitingUntil ? 3000 : false),
		retry: false,
	});
	if (drive.error) return <EditorError error={drive.error} />;
	if (!drive.data) return <output>Checking Google Drive…</output>;
	return (
		<DriveForm
			session={session}
			drive={drive.data}
			base={base}
			onSignIn={() => setWaitingUntil(Date.now() + 300000)}
		/>
	);
}

function DriveForm({
	session,
	drive,
	base,
	onSignIn,
}: {
	session: EditorSession;
	drive: DriveStatus;
	base: string;
	onSignIn: () => void;
}) {
	const [folder, setFolder] = useState(drive.folderId ?? "");
	const [descendants, setDescendants] = useState(drive.includeDescendants);
	const [sourcing, setSourcing] = useState(drive.autonomousSourcing);
	const [download, setDownload] = useState(String(drive.maxDownloadBytes));
	const [cache, setCache] = useState(String(drive.maxCacheBytes));
	const [scopeConsent, setScopeConsent] = useState(false);
	const command = useEditorCommand<EditorAuthorization>(session);
	const folderId = driveFolderId(folder);
	const signInFirst = drive.browserSignIn && !drive.signedIn && drive.status === "disconnected";
	return (
		<div className="space-y-4">
			{drive.status !== "disconnected" && (
				<p className="text-small text-muted-foreground">
					{drive.status} · Last scan{" "}
					{drive.lastScanAt ? new Date(drive.lastScanAt).toLocaleString() : "pending"} · Cache{" "}
					{editorBytes(drive.cacheBytes)}
				</p>
			)}
			{drive.configured && drive.signedIn && drive.status !== "paused" && (
				<DriveFolders session={session} base={base} selected={folderId} onSelect={setFolder} />
			)}
			<form
				className="space-y-3"
				onSubmit={(event) => {
					event.preventDefault();
					if (!folderId || !scopeConsent || !drive.configured || signInFirst) return;
					command.mutate({
						path: `${base}/drive/connect`,
						body: {
							folderId,
							includeDescendants: descendants,
							autonomousSourcing: sourcing,
							maxDownloadBytes: Number(download),
							maxCacheBytes: Number(cache),
							scopeConsent,
						},
					});
				}}
			>
				{drive.configured && !signInFirst && (
					<>
						<EditorField
							label="Google Drive folder link or ID"
							maxLength={2048}
							placeholder="https://drive.google.com/drive/folders/…"
							value={folder}
							onChange={(event) => setFolder(event.target.value)}
							required
						/>
						{folder && !folderId && (
							<p role="alert" className="text-small text-destructive-ink">
								Enter a Google Drive folder link or folder ID.
							</p>
						)}
						<EditorCheck checked={descendants} onChange={setDescendants}>
							Include subfolders
						</EditorCheck>
						<details className="space-y-3 text-small">
							<summary className="cursor-pointer">Download limits and automatic sourcing</summary>
							<EditorCheck checked={sourcing} onChange={setSourcing}>
								Allow autonomous footage sourcing during Request edit. Ask remains read-only.
							</EditorCheck>
							<EditorField
								label="Maximum download bytes per job"
								type="number"
								max={Number.MAX_SAFE_INTEGER}
								min={1}
								step={1}
								required
								value={download}
								onChange={(event) => setDownload(event.target.value)}
							/>
							<EditorField
								label="Maximum cache bytes"
								type="number"
								max={Number.MAX_SAFE_INTEGER}
								min={1}
								step={1}
								required
								value={cache}
								onChange={(event) => setCache(event.target.value)}
							/>
						</details>
					</>
				)}
				{drive.configured ? (
					<>
						<p className="text-small text-muted-foreground">
							Google grants read access to all Drive files. Kinema lists folder names for selection and reads
							footage only inside the linked folder. Consider a separate viewer account.
						</p>
						<EditorCheck checked={scopeConsent} onChange={setScopeConsent}>
							Allow offline read access and folder browsing.
						</EditorCheck>
						{signInFirst ? (
							<Button
								type="button"
								variant="primary"
								disabled={command.isPending || !scopeConsent}
								onClick={() =>
									command.mutate(
										{ path: `${base}/drive/authorize`, body: { scopeConsent } },
										{ onSuccess: onSignIn },
									)
								}
							>
								Sign in with Google
							</Button>
						) : (
							<Button
								type="submit"
								variant="primary"
								disabled={command.isPending || !folderId || !scopeConsent || !drive.scope}
							>
								{drive.status === "disconnected" ? "Link folder" : "Save folder policy"}
							</Button>
						)}
					</>
				) : (
					<div className="space-y-2 border-t border-border pt-4 text-small">
						<h3 className="font-semibold">Set up Google sign-in on this host</h3>
						<p>
							Enable the Drive API and create a Desktop app OAuth client in{" "}
							<a
								className="underline"
								target="_blank"
								rel="noreferrer"
								href="https://developers.google.com/workspace/drive/api/quickstart/nodejs#enable_the_api"
							>
								Google Cloud
							</a>
							. Save the downloaded JSON as <code>kinema-drive.json</code> in Downloads.
						</p>
						<p>Run this from the Kinema folder on the host, then restart Kinema.</p>
						<code className="block wrap-anywhere rounded-md bg-inset p-3">
							node --experimental-transform-types apps/host/src/connectors/sign-in.ts configure-google drive
							.kinema host --consent &lt; ~/Downloads/kinema-drive.json
						</code>
					</div>
				)}
			</form>
			{(drive.status !== "disconnected" || drive.signedIn) && (
				<div className="flex flex-wrap gap-2">
					{drive.status !== "disconnected" && (
						<>
							<Button
								type="button"
								disabled={command.isPending || drive.status !== "connected"}
								onClick={() => command.mutate({ path: `${base}/drive/refresh`, body: {} })}
							>
								Refresh catalogue
							</Button>
							<Button
								type="button"
								disabled={command.isPending}
								onClick={() =>
									command.mutate({
										path: `${base}/drive/${drive.status === "paused" ? "resume" : "pause"}`,
										body: {},
									})
								}
							>
								{drive.status === "paused" ? "Resume" : "Pause"}
							</Button>
						</>
					)}
					<Button
						type="button"
						disabled={command.isPending}
						onClick={() => command.mutate({ path: `${base}/drive/disconnect`, body: {} })}
					>
						Disconnect Drive
					</Button>
				</div>
			)}
			<EditorError error={command.error} />
			{command.data?.instructions && !(drive.signedIn && command.variables?.path.endsWith("/authorize")) && (
				<output className="block text-small">{command.data.instructions}</output>
			)}
		</div>
	);
}
