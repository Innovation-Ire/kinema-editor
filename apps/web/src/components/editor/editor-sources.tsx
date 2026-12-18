import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Button } from "#/components/ui/button.tsx";
import { Textarea } from "#/components/ui/textarea.tsx";
import {
	type EditorModel,
	type EditorSession,
	type EditorUpload,
	type EditorUploadStatus,
	editorApi,
	editorFileChecksum,
	editorKey,
	editorPath,
	editorSourceRanges,
	editorUploadChunk,
	editorUploadState,
	useEditorCommand,
	useEditorMedia,
} from "#/lib/queries/editor.ts";
import { EditorError, EditorField, EditorSelect, editorBytes } from "./editor-controls.tsx";

export function EditorSources({
	session,
	projectId,
	onCreated,
}: {
	session: EditorSession;
	projectId: string;
	onCreated: (id: string) => void;
}) {
	const catalogue = useEditorMedia(session, projectId);
	const media = catalogue.data?.media ?? [];
	const roots = catalogue.data?.roots ?? [];
	const command = useEditorCommand<{ id: string }>(session);
	const client = useQueryClient();
	const [rootId, setRootId] = useState("");
	const [path, setPath] = useState("");
	const [name, setName] = useState("");
	const [brief, setBrief] = useState("");
	const readyCount = media.filter((asset) => asset.state === "ready").length;
	const [selections, setSelections] = useState<{ id: string; mediaId: string; start: string; end: string }[]>(
		[],
	);
	const [error, setError] = useState<unknown>(null);
	const [file, setFile] = useState<File | null>(null);
	const [upload, setUpload] = useState<EditorUpload | null>(null);
	const [busy, setBusy] = useState(false);
	const controller = useRef<AbortController | null>(null);
	const attempt = useRef<{ body: string; key: string } | null>(null);
	const [hashing, setHashing] = useState(false);
	const [hashProgress, setHashProgress] = useState(0);
	const importAttempt = useRef<{ body: string; key: string } | null>(null);
	const base = editorPath("projects", projectId);
	const firstCut = useMutation({
		mutationFn: async () => {
			const model = await editorApi<EditorModel>("/model");
			if (model.status !== "connected" || !model.backgroundAuthorized)
				throw new Error("Connect ChatGPT and enable background work in Settings → Connections.");
			if (!model.verifiedAt) await editorApi("/model/verify", { session, body: {} });
			const body = { name: name.trim(), brief: brief.trim() };
			const serialized = JSON.stringify(body);
			if (attempt.current?.body !== serialized)
				attempt.current = { body: serialized, key: crypto.randomUUID() };
			return editorApi<{ id: string }>(`${base}/sequences`, {
				session,
				body: { ...body, idempotencyKey: attempt.current.key },
			});
		},
		onSuccess: (result) => {
			void client.invalidateQueries({ queryKey: editorKey(session) });
			onCreated(result.id);
		},
	});
	useEffect(() => () => controller.current?.abort(), []);
	const invalidate = () => void client.invalidateQueries({ queryKey: editorKey(session) });
	const transfer = async () => {
		if (!file || busy) return;
		setBusy(true);
		if (file.size === 0) {
			setError(new Error("Choose a nonempty media file."));
			setBusy(false);
			return;
		}
		setError(null);
		const abort = new AbortController();
		controller.current = abort;
		try {
			let checksum: string | undefined;
			if (!upload) {
				setHashing(true);
				setHashProgress(0);
				checksum = await editorFileChecksum(file, abort.signal, setHashProgress);
				setHashing(false);
			}
			let current = editorUploadState(
				upload
					? await editorApi<EditorUploadStatus>(`${base}/uploads/${encodeURIComponent(upload.id)}`, {
							signal: abort.signal,
						})
					: await editorApi<EditorUploadStatus>(`${base}/uploads`, {
							session,
							signal: abort.signal,
							body: {
								filename: file.name,
								size: file.size,
								contentType: file.type || "application/octet-stream",
								checksum,
							},
						}),
			);
			setUpload(current);
			if (
				current.size !== file.size ||
				current.offset < 0 ||
				current.offset > file.size ||
				!Number.isSafeInteger(current.offset)
			)
				throw new Error("The host upload does not match this file.");
			while (current.offset < file.size && current.state === "uploading") {
				const chunkBytes = Math.min(current.chunkBytes, 8 * 1024 * 1024);
				if (!Number.isSafeInteger(chunkBytes) || chunkBytes < 1)
					throw new Error("The host returned an invalid upload chunk limit.");
				const next = await editorUploadChunk(
					session,
					current.id,
					projectId,
					current.offset,
					file.slice(current.offset, current.offset + chunkBytes),
					abort.signal,
				);
				if (next.offset <= current.offset || next.offset > file.size)
					throw new Error("The host returned an invalid upload offset.");
				current = { ...current, offset: next.offset };
				setUpload(current);
			}
			if (current.offset === file.size && current.state === "uploading") {
				await editorApi(`${base}/uploads/${encodeURIComponent(current.id)}/complete`, {
					session,
					signal: abort.signal,
					body: {},
				});
				current = { ...current, state: "complete" };
				setUpload(current);
			}
			invalidate();
		} catch (error) {
			if (!abort.signal.aborted) setError(error);
		} finally {
			setBusy(false);
			setHashing(false);
		}
	};
	return (
		<section className="space-y-4" aria-label="Source media and sequence creation">
			<h2 className="text-regular font-semibold">New edit</h2>
			<EditorError error={catalogue.error} />
			{readyCount > 0 && selections.length === 0 && (
				<form
					className="space-y-2"
					onSubmit={(event) => {
						event.preventDefault();
						if (!firstCut.isPending && name.trim() && brief.trim()) firstCut.mutate();
					}}
				>
					<EditorField
						label="Sequence name"
						required
						maxLength={200}
						value={name}
						onChange={(event) => setName(event.target.value)}
					/>
					<Textarea
						aria-label="First cut brief"
						rows={3}
						required
						maxLength={32000}
						placeholder="Describe the cut you want…"
						value={brief}
						onChange={(event) => setBrief(event.target.value)}
					/>
					<Button type="submit" disabled={firstCut.isPending || !name.trim() || !brief.trim()}>
						{firstCut.isPending
							? "Starting…"
							: `Make first cut from ${readyCount} file${readyCount === 1 ? "" : "s"}`}
					</Button>
					<EditorError error={firstCut.error} />
				</form>
			)}
			{roots.length > 0 && (
				<form
					className="space-y-3"
					onSubmit={(event) => {
						event.preventDefault();
						const identity = JSON.stringify([rootId || roots[0]?.id, path.trim()]);
						if (importAttempt.current?.body !== identity)
							importAttempt.current = { body: identity, key: crypto.randomUUID() };
						command.mutate(
							{
								path: `${base}/imports`,
								body: {
									rootId: rootId || roots[0]?.id,
									relativePath: path.trim(),
									idempotencyKey: importAttempt.current.key,
								},
							},
							{
								onSuccess: () => {
									setPath("");
									importAttempt.current = null;
								},
							},
						);
					}}
				>
					<EditorSelect
						label="Source folder"
						value={rootId || roots[0]?.id || ""}
						options={roots.map((root) => ({ value: root.id, label: root.name }))}
						onChange={setRootId}
					/>
					<EditorField
						label="Relative path"
						required
						value={path}
						onChange={(event) => setPath(event.target.value)}
						placeholder="shoot/camera-a"
					/>
					<Button type="submit" disabled={command.isPending || !path.trim()}>
						Import
					</Button>
				</form>
			)}
			<div className="space-y-3">
				<EditorField
					label="Video or audio file"
					type="file"
					accept="video/*,audio/*"
					disabled={busy || !!upload}
					onChange={(event) => {
						setFile(event.target.files?.[0] ?? null);
						setUpload(null);
					}}
				/>
				{file && (
					<p className="text-small">
						{file.name} · {editorBytes(file.size)}
						{upload
							? ` · ${Math.floor((upload.offset / file.size) * 100)}% transferred · ${upload.state}`
							: ""}
					</p>
				)}
				{busy && (
					<p className="text-mini text-muted-foreground">Keep this tab open until the upload finishes.</p>
				)}
				{file && (
					<div className="flex flex-wrap gap-2">
						<Button
							type="button"
							variant="primary"
							disabled={busy || (upload !== null && upload.state !== "uploading")}
							onClick={() => void transfer()}
						>
							{hashing
								? `Preparing… ${Math.floor(hashProgress * 100)}%`
								: upload
									? "Resume transfer"
									: "Upload file"}
						</Button>
						{busy && (
							<Button type="button" onClick={() => controller.current?.abort()}>
								{hashing ? "Cancel" : "Pause transfer"}
							</Button>
						)}
						{upload && !busy && (
							<Button
								type="button"
								disabled={command.isPending}
								onClick={() => {
									const clear = () => {
										setUpload(null);
										setFile(null);
									};
									if (upload.state === "uploading") {
										setBusy(true);
										void editorApi(`${base}/uploads/${encodeURIComponent(upload.id)}`, {
											session,
											method: "DELETE",
										})
											.then(clear)
											.catch(setError)
											.finally(() => setBusy(false));
									} else clear();
								}}
							>
								{upload.state === "uploading" ? "Cancel transfer" : "Choose another file"}
							</Button>
						)}
					</div>
				)}
			</div>
			<div className="space-y-2">
				{catalogue.isPending && <output>Loading media…</output>}
				{media.map((asset) => (
					<div key={asset.id} className="flex items-center justify-between gap-3">
						<div className="min-w-0">
							<p className="truncate text-small">{asset.name}</p>
							<p className="text-mini text-muted-foreground">
								{asset.state} · {asset.durationFrames} frames · {editorBytes(asset.bytes)}
								{asset.message ? ` · ${asset.message}` : ""}
							</p>
						</div>
						<Button
							type="button"
							size="xs"
							disabled={asset.state !== "ready" || asset.durationFrames < 1}
							onClick={() =>
								setSelections((values) => [
									...values,
									{
										id: crypto.randomUUID(),
										mediaId: asset.id,
										start: "0",
										end: String(asset.durationFrames),
									},
								])
							}
						>
							Add to sequence
						</Button>
					</div>
				))}
			</div>
			{selections.length > 0 && (
				<form
					className="space-y-3 border-t border-border pt-4"
					onSubmit={(event) => {
						event.preventDefault();
						setError(null);
						try {
							const body = { name: name.trim(), sourceRanges: editorSourceRanges(selections, media) };
							const serialized = JSON.stringify(body);
							if (attempt.current?.body !== serialized)
								attempt.current = { body: serialized, key: crypto.randomUUID() };
							command.mutate(
								{ path: `${base}/sequences`, body: { ...body, idempotencyKey: attempt.current.key } },
								{ onSuccess: (result) => onCreated(result.id) },
							);
						} catch (error) {
							setError(error);
						}
					}}
				>
					<h3 className="text-small font-semibold">Clips</h3>
					{selections.map((selection, index) => (
						<div key={selection.id} className="space-y-2 rounded-lg bg-card p-3">
							<p className="text-small">
								{index + 1}.{" "}
								{media.find((asset) => asset.id === selection.mediaId)?.name ?? "Unavailable source"}
							</p>
							<div className="grid grid-cols-2 gap-2">
								<EditorField
									label="Source in frame"
									type="number"
									min={0}
									step={1}
									required
									value={selection.start}
									onChange={(event) =>
										setSelections((values) =>
											values.map((value) =>
												value.id === selection.id ? { ...value, start: event.target.value } : value,
											),
										)
									}
								/>
								<EditorField
									label="Source out frame (exclusive)"
									type="number"
									min={1}
									step={1}
									required
									value={selection.end}
									onChange={(event) =>
										setSelections((values) =>
											values.map((value) =>
												value.id === selection.id ? { ...value, end: event.target.value } : value,
											),
										)
									}
								/>
							</div>
							<div className="flex gap-2">
								<Button
									type="button"
									size="xs"
									disabled={index === 0}
									onClick={() =>
										setSelections((values) => {
											const next = [...values];
											const previous = next[index - 1];
											if (previous) {
												next[index - 1] = selection;
												next[index] = previous;
											}
											return next;
										})
									}
								>
									Move earlier
								</Button>
								<Button
									type="button"
									size="xs"
									onClick={() =>
										setSelections((values) => values.filter((value) => value.id !== selection.id))
									}
								>
									Remove
								</Button>
							</div>
						</div>
					))}
					<EditorField
						label="Sequence name"
						required
						value={name}
						onChange={(event) => setName(event.target.value)}
					/>
					<Button type="submit" variant="primary" disabled={command.isPending || !name.trim()}>
						Create sequence
					</Button>
				</form>
			)}
			<EditorError error={error || command.error} />
		</section>
	);
}
