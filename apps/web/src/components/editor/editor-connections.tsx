import { useState } from "react";
import { Button } from "#/components/ui/button.tsx";
import {
	type EditorAuthorization,
	type EditorSequence,
	type EditorSession,
	editorPath,
	useEditorCommand,
} from "#/lib/queries/editor.ts";
import { EditorCheck, EditorError, EditorField, editorBytes } from "./editor-controls.tsx";

export function EditorConnections({
	session,
	sequence,
}: {
	session: EditorSession;
	sequence: EditorSequence;
}) {
	const { drive, model } = sequence;
	const owner = session.user?.role === "owner";
	const [folder, setFolder] = useState(drive.folderId ?? "");
	const [descendants, setDescendants] = useState(drive.includeDescendants);
	const [sourcing, setSourcing] = useState(drive.autonomousSourcing);
	const [download, setDownload] = useState(String(drive.maxDownloadBytes));
	const [cache, setCache] = useState(String(drive.maxCacheBytes));
	const [background, setBackground] = useState(model.backgroundAuthorized);
	const [scopeConsent, setScopeConsent] = useState(false);
	const command = useEditorCommand<EditorAuthorization>(session);
	const [instructions, setInstructions] = useState<string>();
	const base = editorPath("projects", sequence.projectId);
	const run = (path: string, body: unknown = {}) =>
		command.mutate(
			{ path, body },
			{
				onSuccess: (result) => {
					setInstructions(result?.instructions);
					if (result?.authorizationUrl) {
						const url = new URL(result.authorizationUrl, window.location.origin);
						if (url.protocol === "https:" || url.origin === window.location.origin)
							window.location.assign(url.href);
					}
				},
			},
		);
	return (
		<div className="space-y-6">
			<section className="space-y-3">
				<h2 className="text-regular font-semibold">Host model connection</h2>
				<p className="text-small">
					{model.status} ·{" "}
					{model.verifiedAt && model.model
						? `${model.model} · ${model.reasoning ?? "Default reasoning"}`
						: "Model capability not verified"}
				</p>
				<p className="text-small text-muted-foreground">
					Astra High is available only after this account completes a verification turn. Kinema never silently
					switches model or billing method. Local review and export do not require a model.
				</p>
				{instructions && <output className="block whitespace-pre-wrap text-small">{instructions}</output>}
				{model.message && <output className="text-small text-muted-foreground">{model.message}</output>}
				<EditorCheck checked={background} onChange={setBackground} disabled={!owner}>
					Allow the host to finish submitted requests after this device disconnects.
				</EditorCheck>
				{owner && (
					<div className="flex flex-wrap gap-2">
						<Button
							type="button"
							disabled={command.isPending || !background}
							onClick={() => run("/model/connect", { backgroundAuthorized: background })}
						>
							Sign in with ChatGPT
						</Button>
						<Button
							type="button"
							disabled={command.isPending || model.status !== "connected"}
							onClick={() => run("/model/verify")}
						>
							Verify model access
						</Button>
						<Button
							type="button"
							disabled={command.isPending}
							onClick={() => run("/model/background", { authorized: background })}
						>
							Save background permission
						</Button>
						{model.status !== "disconnected" && (
							<Button type="button" disabled={command.isPending} onClick={() => run("/model/disconnect")}>
								Disconnect model
							</Button>
						)}
					</div>
				)}
			</section>
			<section className="space-y-3 border-t border-border pt-5">
				<h2 className="text-regular font-semibold">Google Drive footage</h2>
				<p className="text-small">
					{drive.status}
					{drive.folderName ? ` · ${drive.folderName}` : ""}
				</p>
				<p className="text-small text-muted-foreground">
					Last scan: {drive.lastScanAt ? new Date(drive.lastScanAt).toLocaleString() : "Not scanned"} · Cache:{" "}
					{editorBytes(drive.cacheBytes)}
				</p>
				<p className="text-small text-muted-foreground">
					Read-only access. Disconnect pauses external reads and incomplete transfers; verified originals used
					in saved revisions remain on this host. Drive originals are never modified.
				</p>
				<form
					className="space-y-3"
					onSubmit={(event) => {
						event.preventDefault();
						run(`${base}/drive/connect`, {
							folderId: folder.trim(),
							includeDescendants: descendants,
							autonomousSourcing: sourcing,
							maxDownloadBytes: Number(download),
							maxCacheBytes: Number(cache),
							scopeConsent,
						});
					}}
				>
					<EditorField
						label="Approved Drive folder ID"
						value={folder}
						onChange={(event) => setFolder(event.target.value)}
						required
						disabled={!owner}
					/>
					<EditorCheck checked={descendants} onChange={setDescendants} disabled={!owner}>
						Include subfolders
					</EditorCheck>
					<EditorCheck checked={sourcing} onChange={setSourcing} disabled={!owner}>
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
						disabled={!owner}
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
						disabled={!owner}
					/>
					<p className="text-small text-muted-foreground">
						Requested Google scope: {drive.scope || "Not configured by host"}. Folder selection alone does not
						limit account-wide read access. Prefer a dedicated Google identity with viewer access only to
						approved folders.
					</p>
					<EditorCheck checked={scopeConsent} onChange={setScopeConsent} disabled={!owner}>
						I understand this scope and authorize offline read access to the selected folder under these
						limits.
					</EditorCheck>
					{owner && (
						<Button type="submit" disabled={command.isPending || !scopeConsent || !drive.scope}>
							{drive.status === "disconnected" ? "Link folder" : "Save folder policy"}
						</Button>
					)}
				</form>
				{owner && drive.status !== "disconnected" && (
					<div className="flex flex-wrap gap-2">
						<Button type="button" disabled={command.isPending} onClick={() => run(`${base}/drive/refresh`)}>
							Refresh catalogue
						</Button>
						<Button
							type="button"
							disabled={command.isPending}
							onClick={() => run(`${base}/drive/${drive.status === "paused" ? "resume" : "pause"}`)}
						>
							{drive.status === "paused" ? "Resume" : "Pause"}
						</Button>
						<Button
							type="button"
							disabled={command.isPending}
							onClick={() => run(`${base}/drive/disconnect`)}
						>
							Disconnect Drive
						</Button>
					</div>
				)}
			</section>
			<EditorError error={command.error} />
		</div>
	);
}
