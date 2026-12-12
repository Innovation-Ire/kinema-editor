// "New version" and "Add variant" for a cut: pick a file (and, for a variant,
// name the look), then the upload queue creates the video through the v2
// endpoints (POST /videos/:id/versions or /videos/:id/variants) and uploads
// the file into it. Once the new video exists the page opens it; the dock
// shows the upload's progress.
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { FileIcon } from "#/components/icons/icons.tsx";
import { SheetDialog, SheetDialogField } from "#/components/kit/sheet-dialog.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Input } from "#/components/ui/input.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "#/components/ui/select.tsx";
import { stackVideos, versionLabel } from "#/lib/queries/video.ts";
import { formatBytes } from "#/lib/upload/format.ts";
import { useUploadQueue } from "#/lib/upload/queue-store.ts";
import { type VersionGroup, type Video, variantName } from "#shared/contract.ts";

export type NewLookMode = "version" | "variant";

import { MEDIA_ACCEPT } from "#shared/photos.ts";

/** The look a new version starts from: the head (the latest version's pick, else its newest variant). */
export function defaultBase(versions: readonly VersionGroup[]) {
	const all = stackVideos(versions);
	return all.find((video) => video.isHead) ?? all.at(-1) ?? null;
}

export function NewLookDialog({
	mode,
	video,
	versions,
	teamSlug,
	onClose,
}: {
	mode: NewLookMode;
	/** The video on screen: a variant joins its version. */
	video: Video;
	versions: readonly VersionGroup[];
	teamSlug: string;
	onClose: () => void;
}) {
	const navigate = useNavigate();
	const { items, enqueue } = useUploadQueue();
	const fileInput = useRef<HTMLInputElement>(null);
	const all = stackVideos(versions);
	const nextVersion = Math.max(0, ...all.map((entry) => entry.versionNumber)) + 1;
	const [baseId, setBaseId] = useState(() => defaultBase(versions)?.id ?? video.id);
	const base = all.find((entry) => entry.id === baseId) ?? video;
	const [name, setName] = useState("");
	const [file, setFile] = useState<File | null>(null);
	const [pendingId, setPendingId] = useState<string | null>(null);
	const pending = pendingId ? items.find((item) => item.id === pendingId) : undefined;

	const trimmed = name.trim();
	const nameValid = (mode === "version" && trimmed === "") || variantName.safeParse(trimmed).success;
	const taken =
		mode === "variant" &&
		trimmed !== "" &&
		all.some(
			(entry) =>
				entry.versionNumber === video.versionNumber && entry.variant?.toLowerCase() === trimmed.toLowerCase(),
		);

	/* The queue made the video: open it. Or it failed before it could. Or
	   it waits behind another upload (the queue runs one at a time): the
	   dialog doesn't hold the page meanwhile; the dock shows it, and the new
	   look joins the stack when its upload starts. */
	const queuedBehind =
		pending?.state === "queued" &&
		items.some(
			(item) =>
				item.id !== pending.id &&
				(item.state === "starting" || item.state === "uploading" || item.state === "finishing"),
		);
	useEffect(() => {
		if (!pending) return;
		if (queuedBehind) {
			setPendingId(null);
			onClose();
			toast.info(mode === "version" ? `v${nextVersion} is queued` : `“${trimmed}” is queued`, {
				description: "It joins this cut’s stack when its upload starts, after the one in progress.",
			});
		} else if (pending.videoId) {
			setPendingId(null);
			onClose();
			toast.success(mode === "version" ? `Uploading v${nextVersion}` : `Uploading “${trimmed}”`);
			void navigate({ to: "/t/$teamSlug/v/$videoId", params: { teamSlug, videoId: pending.videoId } });
		} else if (pending.state === "failed" || pending.state === "cancelled") {
			setPendingId(null);
			if (pending.state === "failed")
				toast.error("Couldn’t start the upload", { description: pending.error ?? undefined });
		}
	}, [pending, queuedBehind, navigate, teamSlug, onClose, mode, nextVersion, trimmed]);

	const confirm = () => {
		if (!file) return;
		setPendingId(
			enqueue({
				folderId: video.folderId,
				teamSlug,
				file,
				kind: "cut",
				title: base.title,
				resolutionTier: base.resolutionTier,
				...(mode === "version"
					? { versionOf: base.id, variant: trimmed || null }
					: { variantOf: video.id, variant: trimmed }),
			}),
		);
	};

	return (
		<SheetDialog
			open
			onOpenChange={(open) => {
				if (!open && pendingId === null) onClose();
			}}
			title={
				mode === "version" ? `New version (v${nextVersion})` : `Add a variant to v${video.versionNumber}`
			}
			description={
				mode === "version"
					? "Upload the next revision of this cut. Comments on earlier versions stay where they were made."
					: "Upload an alternative of this version side by side, like another grade or a shorter cut. Pick the one you want later."
			}
			confirmLabel={mode === "version" ? `Upload v${nextVersion}` : "Upload variant"}
			confirmDisabled={file === null || !nameValid || taken}
			pending={pendingId !== null}
			onConfirm={confirm}
		>
			{mode === "version" && all.length > 1 ? (
				<SheetDialogField
					label="Based on"
					hint="Its title and encode resolution carry over. The pick is the default."
				>
					{(id) => (
						<Select<string> value={baseId} onValueChange={(value) => value && setBaseId(value)}>
							<SelectTrigger id={id} className="w-full">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{[...all].reverse().map((entry) => (
									<SelectItem key={entry.id} value={entry.id}>
										{labelFor(all, entry.id)}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					)}
				</SheetDialogField>
			) : null}
			<SheetDialogField
				label={mode === "version" ? "Look name (optional)" : "Look name"}
				hint={
					taken
						? `v${video.versionNumber} already has a look called “${trimmed}”.`
						: mode === "version"
							? "Name it if this version will have several looks, like “Warm”."
							: "Like “Steel blue” or “15 s cut”. Unique within the version."
				}
			>
				{(id) => (
					<Input
						id={id}
						value={name}
						autoFocus={mode === "variant"}
						autoComplete="off"
						maxLength={60}
						placeholder={mode === "version" ? "Unnamed" : "Steel blue"}
						aria-invalid={taken || undefined}
						onChange={(event) => setName(event.target.value)}
					/>
				)}
			</SheetDialogField>
			<SheetDialogField label="File">
				<div className="flex min-w-0 items-center gap-3">
					<Button variant="secondary" size="sm" onClick={() => fileInput.current?.click()}>
						<FileIcon />
						{file ? "Choose another…" : "Choose file…"}
					</Button>
					{file ? (
						<span className="min-w-0 truncate text-small text-muted-foreground">
							{file.name} · {formatBytes(file.size)}
						</span>
					) : null}
				</div>
				{/* The picker behind "Choose file…"; the key opens it. */}
				<Input
					ref={fileInput}
					type="file"
					accept={MEDIA_ACCEPT}
					tabIndex={-1}
					aria-hidden
					className="hidden"
					onChange={(event) => {
						const picked = event.target.files?.[0];
						event.target.value = "";
						if (picked) setFile(picked);
					}}
				/>
			</SheetDialogField>
		</SheetDialog>
	);
}

function labelFor(all: readonly Video[], id: string) {
	const entry = all.find((video) => video.id === id);
	if (!entry) return "";
	const notes = [entry.isHead ? "current" : null, entry.picked && !entry.isHead ? "picked" : null].filter(
		Boolean,
	);
	return notes.length > 0 ? `${versionLabel(entry)} (${notes.join(", ")})` : versionLabel(entry);
}
