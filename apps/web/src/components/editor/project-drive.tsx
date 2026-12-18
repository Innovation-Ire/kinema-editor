import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { CloudIcon, OpenExternalIcon } from "#/components/icons/icons.tsx";
import { SheetDialogBody, SheetDialogContent, SheetDialogHeader } from "#/components/kit/sheet-dialog.tsx";
import { MediaGrid } from "#/components/molecules/media/media-grid.tsx";
import type { ViewMode } from "#/components/molecules/view-controls.tsx";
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
import { formatBytes } from "#/lib/upload/format.ts";
import { cn } from "#/lib/utils.ts";
import { EditorCheck, EditorError, EditorField, EditorSelect, editorBytes } from "./editor-controls.tsx";

export function DriveDialog({
	projectId,
	linked,
	compact,
}: {
	projectId?: string;
	linked?: boolean;
	compact?: boolean;
}) {
	const label = linked ? "Manage Drive" : "Connect Google Drive";
	return (
		<Dialog>
			<DialogTrigger
				render={<Button size={compact ? "icon" : "sm"} variant="secondary" aria-label={label} />}
			>
				{compact ? <CloudIcon /> : label}
			</DialogTrigger>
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
	return projectId ? (
		<ProjectDrive session={session.data} projectId={projectId} />
	) : (
		<DriveProjects session={session.data} />
	);
}

export function DriveProjects({ session }: { session: EditorSession }) {
	const projects = useEditorProjects(session);
	const [selected, setSelected] = useState<string>();
	if (projects.error) return <EditorError error={projects.error} />;
	if (!projects.data) return <output>Loading folders…</output>;
	const options = projects.data.projects;
	const projectId = selected ?? options[0]?.id;
	if (!projectId) return <p>Create a Kinema folder first.</p>;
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

type DriveFile = {
	createdAt: number;
	id: string;
	name: string;
	bytes: number;
	mimeType: string | null;
	url: string;
};
export type DriveListing = {
	linked: boolean;
	folderName?: string | null;
	scanned?: boolean;
	files: DriveFile[];
};

export function DriveFiles({
	session,
	projectId,
	listing,
	files,
	view,
}: {
	session: EditorSession;
	projectId: string;
	listing: DriveListing;
	files: DriveFile[];
	view: ViewMode;
}) {
	const sync = useEditorCommand(session);
	const [limit, setLimit] = useState(60);
	const base = editorPath("projects", projectId);
	const gallery = useRef<HTMLElement>(null);
	const visibleFiles = useMemo(() => files.slice(0, limit), [files, limit]);
	useEffect(() => {
		if (!gallery.current || !visibleFiles.length) return;
		const pending = new Set<HTMLImageElement>();
		const loading = new Set<HTMLImageElement>();
		const load = () => {
			for (const image of pending) {
				if (loading.size >= 2) break;
				pending.delete(image);
				observer.unobserve(image);
				loading.add(image);
				image.onload = image.onerror = () => {
					image.hidden = !image.naturalWidth;
					loading.delete(image);
					load();
				};
				image.src = `/api/editor${base}/drive/files/${encodeURIComponent(image.dataset.asset ?? "")}/thumbnail`;
			}
		};
		const observer = new IntersectionObserver(
			(entries) => {
				for (const entry of entries) {
					const image = entry.target as HTMLImageElement;
					if (entry.isIntersecting) pending.add(image);
					else pending.delete(image);
				}
				load();
			},
			{ rootMargin: view === "grid" ? "300px" : "120px" },
		);
		for (const image of gallery.current.querySelectorAll<HTMLImageElement>("img[data-asset]:not([src])"))
			observer.observe(image);
		return () => {
			observer.takeRecords();
			observer.disconnect();
			for (const image of loading) {
				image.onload = image.onerror = null;
				image.removeAttribute("src");
			}
		};
	}, [base, visibleFiles, view]);
	const rows = visibleFiles.map((file) => (
		<li key={file.id} data-media-item data-media-id={file.id} className="min-w-0">
			<a
				href={file.url}
				target="_blank"
				rel="noreferrer"
				data-media-focus
				className={cn(
					"flex gap-2 rounded-md hover:bg-state-hover",
					view === "grid" ? "flex-col" : "items-center py-2",
				)}
			>
				<div
					className={cn(
						"relative grid place-items-center overflow-hidden rounded-md bg-muted text-muted-foreground",
						view === "grid" ? "aspect-video w-full" : "h-10 w-16 shrink-0",
					)}
				>
					<CloudIcon className="size-5" />
					<img
						data-asset={file.id}
						fetchPriority="low"
						alt=""
						className="absolute inset-0 size-full object-cover"
					/>
				</div>
				<span className="flex min-w-0 flex-1 items-center gap-2 text-small">
					<span className="truncate">{file.name}</span>
					<OpenExternalIcon className="size-4 shrink-0 text-muted-foreground" />
				</span>
				<span className="text-mini text-muted-foreground">{formatBytes(file.bytes)}</span>
			</a>
		</li>
	));
	return (
		<section ref={gallery} className="flex min-w-0 flex-col gap-3">
			<div className="flex items-center justify-between gap-3">
				<h2 className="flex min-w-0 items-center gap-2 text-regular font-semibold">
					<CloudIcon className="size-5 shrink-0" />
					<span className="truncate">{listing.folderName ?? "Google Drive"}</span>
					<span className="text-small font-normal text-muted-foreground">{files.length}</span>
				</h2>
				<Button
					size="sm"
					variant="secondary"
					disabled={sync.isPending}
					onClick={() => sync.mutate({ path: `${base}/drive/refresh`, body: {} })}
				>
					{sync.isPending ? "Syncing…" : "Sync folder"}
				</Button>
			</div>
			<EditorError error={sync.error} />
			{!files.length ? (
				<p className="text-small text-muted-foreground">
					{listing.scanned ? "No files found in Drive." : "Sync to load Drive files."}
				</p>
			) : view === "grid" ? (
				<MediaGrid label="Google Drive files">{rows}</MediaGrid>
			) : (
				<ul aria-label="Google Drive files" className="divide-y divide-border">
					{rows}
				</ul>
			)}
			{files.length > limit && (
				<Button variant="secondary" onClick={() => setLimit(limit + 60)}>
					Show more
				</Button>
			)}
		</section>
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
				<h3 className="min-w-0 truncate text-small font-semibold">
					{options.find((option) => option.value === selected)?.label ?? "Choose a folder"}
				</h3>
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
					Some folders are missing. Refresh or paste a link.
				</p>
			)}
			{folders.data && (
				<>
					<EditorField
						label="Search Drive"
						type="search"
						maxLength={256}
						value={filter}
						onChange={(event) => setFilter(event.target.value)}
					/>
					<div className="flex max-h-40 flex-col gap-1 overflow-y-auto rounded-md border border-border p-1">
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
			key={String(drive.data.signedIn)}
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
	const [consent, setConsent] = useState(false);
	const scopeConsent = consent || drive.signedIn;
	const command = useEditorCommand<EditorAuthorization>(session);
	const folderId = driveFolderId(folder);
	const signInFirst = drive.browserSignIn && !drive.signedIn && drive.status === "disconnected";
	return (
		<div className="space-y-3">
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
				{drive.configured && !signInFirst && drive.status !== "paused" && (
					<>
						<details className="space-y-2 text-small">
							<summary className="cursor-pointer">Paste a folder link</summary>
							<EditorField
								label="Folder link or ID"
								maxLength={2048}
								placeholder="https://drive.google.com/drive/folders/…"
								value={folder}
								onChange={(event) => setFolder(event.target.value)}
							/>
							{folder && !folderId && (
								<p role="alert" className="text-small text-destructive-ink">
									Enter a Google Drive folder link or folder ID.
								</p>
							)}
						</details>
						<EditorCheck checked={descendants} onChange={setDescendants}>
							Include subfolders
						</EditorCheck>
						<details className="space-y-3 text-small">
							<summary className="cursor-pointer">Advanced</summary>
							<EditorCheck checked={sourcing} onChange={setSourcing}>
								Let ChatGPT find footage for edits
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
						{!drive.signedIn && (
							<EditorCheck checked={consent} onChange={setConsent}>
								Allow offline read access to all Drive files
							</EditorCheck>
						)}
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
							drive.status !== "paused" && (
								<Button
									type="submit"
									variant="primary"
									disabled={command.isPending || !folderId || !scopeConsent || !drive.scope}
								>
									{command.isPending && command.variables?.path.endsWith("/connect")
										? "Syncing…"
										: drive.status === "disconnected"
											? "Link folder"
											: "Save changes"}
								</Button>
							)
						)}
					</>
				) : (
					<details className="space-y-2 text-small">
						<summary className="cursor-pointer">Set up Google sign-in</summary>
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
					</details>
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
								Sync folder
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
