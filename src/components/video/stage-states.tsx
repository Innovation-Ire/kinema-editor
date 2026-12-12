import { useRef } from "react";
import { ArrowClockwiseIcon, UploadIcon, WarningCircleIcon } from "#/components/icons/icons.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Input } from "#/components/ui/input.tsx";
import { PixelStatusGlyph } from "#/components/ui/pixel-status-glyph.tsx";
import { Progress } from "#/components/ui/progress.tsx";
import { toastApiError } from "#/lib/api-errors.ts";
import { useReprocessVideo } from "#/lib/queries/video.ts";
import { formatEta } from "#/lib/upload/format.ts";
import { useUploadForVideo, useUploadQueue } from "#/lib/upload/queue-store.ts";
import type { Video } from "#shared/contract.ts";
import { formatBytes } from "./format.ts";

/* What the picture shows while there's nothing to play:
   centred on the black stage,
   one status line, a progress bar and one muted line, and a single
   secondary key when there's something to do. */

function StateFrame({ children }: { children: React.ReactNode }) {
	return (
		<div className="absolute inset-0 grid place-items-center px-6">
			<div className="flex max-w-sm flex-col items-center gap-3 text-center">{children}</div>
		</div>
	);
}

export function UploadingState({
	video,
	teamSlug,
	canEdit,
}: {
	video: Video;
	teamSlug: string;
	canEdit: boolean;
}) {
	const local = useUploadForVideo(video.id);
	const { resumeInto } = useUploadQueue();
	const fileInput = useRef<HTMLInputElement>(null);
	const file = video.proxy.status === "uploading" ? video.proxy : video.source;
	const active = local !== null && ["queued", "starting", "uploading", "finishing"].includes(local.state);
	const fraction = active ? (local.progress?.fraction ?? null) : file.uploadedFraction;
	const detail =
		active && local.progress
			? [
					`${formatBytes(local.progress.uploadedBytes)} of ${formatBytes(local.progress.totalBytes)}`,
					formatEta(local.progress.etaSeconds),
				]
					.filter(Boolean)
					.join(" · ")
			: file.sizeBytes
				? `${formatBytes(file.sizeBytes)} file`
				: null;
	return (
		<StateFrame>
			<p className="flex items-center gap-2 text-regular font-medium text-foreground">
				<PixelStatusGlyph status="working" />
				Uploading{fraction === null ? "" : ` · ${Math.round(fraction * 100)}%`}
			</p>
			<Progress
				value={fraction === null ? null : fraction * 100}
				className="w-60"
				aria-label="Upload progress"
			/>
			{detail ? <p className="text-mini text-muted-foreground tabular-nums">{detail}</p> : null}
			{!active && canEdit ? (
				<>
					<Button variant="secondary" size="sm" onClick={() => fileInput.current?.click()}>
						<UploadIcon />
						Resume upload
					</Button>
					<Input
						ref={fileInput}
						type="file"
						tabIndex={-1}
						aria-hidden
						className="hidden"
						onChange={(event) => {
							const picked = event.target.files?.[0];
							event.target.value = "";
							if (picked) resumeInto({ video, teamSlug, file: picked });
						}}
					/>
				</>
			) : null}
		</StateFrame>
	);
}

export function EncodingState() {
	return (
		<StateFrame>
			<p className="flex items-center gap-2 text-regular font-medium text-foreground">
				<PixelStatusGlyph status="working" />
				Encoding for playback
			</p>
			<Progress value={null} className="w-60" aria-label="Encoding" />
			<p className="text-mini text-muted-foreground">Camera originals and ProRes exports take longer.</p>
		</StateFrame>
	);
}

export function FailedState({ video, canEdit }: { video: Video; canEdit: boolean }) {
	const reprocess = useReprocessVideo(video.id);
	const canRetry = canEdit && (video.source.status === "ready" || video.proxy.status === "ready");
	return (
		<StateFrame>
			<WarningCircleIcon className="size-6 text-status-failed" />
			<p className="text-regular font-medium text-foreground">Couldn’t encode this video</p>
			<p className="text-mini text-muted-foreground">
				{video.errorMessage ?? "Mux couldn’t process the file."}
			</p>
			{canRetry ? (
				<Button
					variant="secondary"
					size="sm"
					disabled={reprocess.isPending}
					aria-busy={reprocess.isPending || undefined}
					onClick={() =>
						reprocess.mutate(video.resolutionTier, {
							onError: (error) => toastApiError("Couldn’t retry", error),
						})
					}
				>
					<ArrowClockwiseIcon />
					Try again
				</Button>
			) : null}
		</StateFrame>
	);
}

/** The stream didn't start (a session error). */
export function PlaybackErrorState({ message, onRetry }: { message: string; onRetry: () => void }) {
	return (
		<StateFrame>
			<WarningCircleIcon className="size-6 text-status-failed" />
			<p className="text-regular font-medium text-foreground">Couldn’t start playback</p>
			<p className="text-mini text-muted-foreground">{message}</p>
			<Button variant="secondary" size="sm" onClick={onRetry}>
				<ArrowClockwiseIcon />
				Try again
			</Button>
		</StateFrame>
	);
}
