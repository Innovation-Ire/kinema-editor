// What to do with dropped or picked files before they upload: cut or raw,
// title, encode resolution, and (for one cut) whether it's a new version of
// an existing cut. Browser uploads send the file as the original only; the
// Mac uploader is the faster path for big files because it sends a small
// review copy first.
import { useState } from "react";
import { pluralize, titleFromFileName } from "#/components/folders/format.ts";
import { InfoIcon } from "#/components/icons/icons.tsx";
import { SegmentedControl } from "#/components/kit/segmented-control.tsx";
import { SheetDialog, SheetDialogField } from "#/components/kit/sheet-dialog.tsx";
import { STATUS_TONE_CLASS, TONE_INK_CLASS } from "#/components/kit/status-tone.ts";
import { Input } from "#/components/ui/input.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "#/components/ui/select.tsx";
import { versionLabel } from "#/lib/queries/video.ts";
import { formatBytes } from "#/lib/upload/format.ts";
import type { EnqueueUploadRequest } from "#/lib/upload/queue-store.ts";
import { cn } from "#/lib/utils.ts";
import { MAX_FILE_SIZE_BYTES, type ResolutionTier, type Video, type VideoKind } from "#shared/contract.ts";
import { photoType } from "#shared/photos.ts";

/** Above this, the Mac uploader's review-copy-first flow is worth suggesting. */
const BIG_FILE_BYTES = 20e9;

const DEFAULT_TIER: Record<VideoKind, ResolutionTier> = { cut: "2160p", raw: "1080p" };

const KIND_OPTIONS = [
	{ value: "cut", label: "Cut" },
	{ value: "raw", label: "Raw footage" },
] as const;

const TIER_OPTIONS = [
	{ value: "1080p", label: "1080p" },
	{ value: "2160p", label: "4K" },
] as const;

export type UploadDialogRequest = Omit<EnqueueUploadRequest, "teamSlug">;

export function UploadDialog({
	files,
	folderId,
	folderName,
	defaultKind,
	cuts,
	onConfirm,
	onClose,
}: {
	files: File[];
	folderId: string;
	folderName: string;
	defaultKind: VideoKind;
	/** Cuts in this folder, for “New version of…”. */
	cuts: readonly Video[];
	onConfirm: (requests: UploadDialogRequest[]) => void;
	onClose: () => void;
}) {
	const tooLarge = files.filter((file) => file.size > MAX_FILE_SIZE_BYTES);
	const accepted = files.filter((file) => file.size <= MAX_FILE_SIZE_BYTES);
	const single = accepted.length === 1 ? accepted[0] : undefined;
	const [kind, setKind] = useState<VideoKind>(defaultKind);
	const [tier, setTier] = useState<ResolutionTier | null>(null);
	const [title, setTitle] = useState(single ? titleFromFileName(single.name) : "");
	const [versionOf, setVersionOf] = useState<string | null>(null);
	const resolutionTier = tier ?? DEFAULT_TIER[kind];
	const totalBytes = accepted.reduce((sum, file) => sum + file.size, 0);
	const hasBigFile = accepted.some((file) => file.size > BIG_FILE_BYTES);
	const canVersion = kind === "cut" && single !== undefined && cuts.length > 0;
	const trimmedTitle = title.trim();

	const confirm = () => {
		if (accepted.length === 0) return;
		onConfirm(
			accepted.map((file) => ({
				folderId,
				file,
				kind,
				title: single ? trimmedTitle : titleFromFileName(file.name),
				resolutionTier,
				versionOf: canVersion ? versionOf : null,
			})),
		);
	};

	return (
		<SheetDialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title={single ? `Upload “${single.name}”` : `Upload ${pluralize(accepted.length, "file")}`}
			description={`To “${folderName}”`}
			confirmLabel={accepted.length > 1 ? `Upload ${accepted.length}` : "Upload"}
			confirmDisabled={accepted.length === 0 || (single !== undefined && trimmedTitle.length === 0)}
			onConfirm={confirm}
			submitOnEnter
			footerHint={accepted.length > 0 ? formatBytes(totalBytes) : undefined}
		>
			<SheetDialogField label="Type">
				<SegmentedControl<VideoKind>
					aria-label="Type"
					value={kind}
					onValueChange={setKind}
					options={KIND_OPTIONS}
					stretch="full"
				/>
			</SheetDialogField>
			{single ? (
				<SheetDialogField label="Title">
					{(id) => (
						<Input
							id={id}
							value={title}
							autoComplete="off"
							maxLength={200}
							onFocus={(event) => event.currentTarget.select()}
							onChange={(event) => setTitle(event.target.value)}
						/>
					)}
				</SheetDialogField>
			) : null}
			{canVersion ? (
				<SheetDialogField
					label="New version of"
					hint="Adds this upload as the next version of an existing cut, on top of its current pick."
				>
					{(id) => (
						<Select<string | null> value={versionOf} onValueChange={(value) => setVersionOf(value ?? null)}>
							<SelectTrigger id={id} className="w-full">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value={null}>Nothing, it’s a new cut</SelectItem>
								{cuts.map((cut) => (
									<SelectItem key={cut.stackId} value={cut.id}>
										{cut.title} ({versionLabel(cut)})
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					)}
				</SheetDialogField>
			) : null}
			{accepted.some((file) => !photoType(file)) ? (
				<SheetDialogField
					label="Encode resolution"
					hint={
						resolutionTier === "2160p"
							? "4K playback for checking focus and grain."
							: "Lighter to store; you can re-encode at 4K later."
					}
				>
					<SegmentedControl<ResolutionTier>
						aria-label="Encode resolution"
						value={resolutionTier}
						onValueChange={setTier}
						options={TIER_OPTIONS}
						stretch="full"
					/>
				</SheetDialogField>
			) : null}
			{!single && accepted.length > 1 ? (
				<p className="text-small text-muted-foreground">Each item is titled from its file name.</p>
			) : null}
			{hasBigFile ? (
				<div
					className={cn(
						STATUS_TONE_CLASS.info,
						TONE_INK_CLASS,
						"flex items-start gap-2.5 rounded-lg bg-(--tone)/8 px-3 py-2.5 text-small text-pretty",
					)}
				>
					<InfoIcon aria-hidden className="mt-px size-4 shrink-0 text-(--tone)" />
					<p>
						Files over 20 GB start review sooner from the Mac uploader, which sends a small review copy first:{" "}
						<code className="font-mono">kinema upload &lt;file&gt;</code>. Here the whole original uploads
						before processing starts.
					</p>
				</div>
			) : null}
			{tooLarge.length > 0 ? (
				<p role="alert" className="text-small text-destructive-ink">
					{tooLarge.length === 1
						? `“${tooLarge[0]?.name}” is over the ${formatBytes(MAX_FILE_SIZE_BYTES)} limit and won’t upload.`
						: `${tooLarge.length} files are over the ${formatBytes(MAX_FILE_SIZE_BYTES)} limit and won’t upload.`}
				</p>
			) : null}
		</SheetDialog>
	);
}
