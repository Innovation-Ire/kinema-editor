import { useQueries, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactElement, type ReactNode, useState } from "react";
import {
	ArrowClockwiseIcon,
	CheckIcon,
	UploadIcon,
	WarningCircleIcon,
	XIcon,
} from "#/components/icons/icons.tsx";
import { ConfirmDialog, ConfirmSubject } from "#/components/kit/confirm-dialog.tsx";
import { MediaStatusLabel, ProgressLine } from "#/components/molecules/media/media-status.tsx";
import { Button } from "#/components/ui/button.tsx";
import { PixelStatusGlyph } from "#/components/ui/pixel-status-glyph.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "#/components/ui/popover.tsx";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import { folderQueryOptions } from "#/lib/queries/folders.ts";
import { videoQueryOptions } from "#/lib/queries/video.ts";
import { formatBitrate, formatBytes, formatEta } from "#/lib/upload/format.ts";
import { isUploadActive, type UploadQueueItem, useUploadQueue } from "#/lib/upload/queue-store.ts";
import { cn } from "#/lib/utils.ts";
import type { VideoStatus } from "#shared/contract.ts";

/* Uploads as global chrome: the
   sidebar's UploadStatus row, the phone header's ring key, and this
   popover with the queue. Nothing floats in a page corner. One summary
   (useUploadsSummary) words the state for all three, so uploading reads
   the same everywhere:

   - "Uploading 2 files" + percent once bytes move (a sliding line before);
   - "1 upload failed" (stays until dismissed in the list);
   - "Encoding 1 video" while Mux makes the review copies;
   - "2 uploaded" with a check, which clears itself after 8s. */

/* Bigger than this, cancelling asks first: that's minutes of upload. */
const CONFIRM_CANCEL_BYTES = 1024 ** 3;

export type UploadsSummary = {
	items: readonly UploadQueueItem[];
	kind: "idle" | "uploading" | "failed" | "encoding" | "done";
	label: string;
	/* 0..1 across the active uploads once bytes move; null before. */
	fraction: number | null;
	/* Where each finished upload's video has got to. */
	statuses: ReadonlyMap<string, VideoStatus>;
};

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export function useUploadsSummary(): UploadsSummary {
	const { items } = useUploadQueue();
	const finished = items.filter((item) => item.state === "done" && item.videoId !== null);
	/* Each finished video's own query polls while it encodes. */
	const watched = useQueries({
		queries: finished.map((item) => ({
			...videoQueryOptions(item.videoId ?? ""),
			select: (data: { video: { status: VideoStatus } }) => data.video.status,
		})),
	});
	const statuses = new Map<string, VideoStatus>();
	finished.forEach((item, index) => {
		const status = watched[index]?.data;
		if (item.videoId) statuses.set(item.videoId, status ?? "processing");
	});

	const visible = items.filter((item) => item.state !== "cancelled");
	const active = visible.filter(isUploadActive);
	const failed = visible.filter((item) => item.state === "failed").length;
	const encoding = [...statuses.values()].filter(
		(status) => status === "processing" || status === "uploading",
	).length;

	if (active.length > 0) {
		const total = active.reduce((sum, item) => sum + item.sizeBytes, 0);
		const sent = active.reduce((sum, item) => sum + (item.progress?.uploadedBytes ?? 0), 0);
		return {
			items: visible,
			kind: "uploading",
			label: `Uploading ${plural(active.length, "file", "files")}`,
			fraction: sent > 0 && total > 0 ? sent / total : null,
			statuses,
		};
	}
	if (failed > 0) {
		return {
			items: visible,
			kind: "failed",
			label: plural(failed, "upload failed", "uploads failed"),
			fraction: null,
			statuses,
		};
	}
	if (encoding > 0) {
		return {
			items: visible,
			kind: "encoding",
			label: `Encoding ${plural(encoding, "video", "videos")}`,
			fraction: null,
			statuses,
		};
	}
	if (visible.length > 0) {
		return { items: visible, kind: "done", label: `${visible.length} uploaded`, fraction: 1, statuses };
	}
	return { items: visible, kind: "idle", label: "", fraction: null, statuses };
}

/* The state's 16px glyph, in the sidebar row's leading slot. */
export function UploadsGlyph({ summary, className }: { summary: UploadsSummary; className?: string }) {
	switch (summary.kind) {
		case "failed":
			return (
				<WarningCircleIcon aria-hidden className={cn("size-4 shrink-0 text-destructive-ink", className)} />
			);
		case "encoding":
			/* The pixel glyph draws at 12px; the span keeps the 16px icon slot. */
			return (
				<span aria-hidden className={cn("grid size-4 shrink-0 place-items-center text-info", className)}>
					<PixelStatusGlyph status="working" />
				</span>
			);
		case "done":
			return <CheckIcon aria-hidden className={cn("size-4 shrink-0 text-status-ready", className)} />;
		default:
			return <UploadIcon aria-hidden className={cn("size-4 shrink-0", className)} />;
	}
}

/* The rail's (and the phone header's) 20px ring around the glyph: the
   percent as an arc, a 30% arc turning before bytes move (still under
   reduced motion). */
export function UploadsRing({ summary }: { summary: UploadsSummary }) {
	const radius = 9;
	const circumference = 2 * Math.PI * radius;
	const share = summary.kind === "uploading" ? summary.fraction : summary.kind === "done" ? 1 : null;
	return (
		<span aria-hidden className="relative grid size-5 shrink-0 place-items-center">
			<svg aria-hidden="true" viewBox="0 0 20 20" className="absolute inset-0 size-5 -rotate-90">
				<circle cx="10" cy="10" r={radius} fill="none" strokeWidth="1.5" className="stroke-foreground/15" />
				{summary.kind === "uploading" || summary.kind === "done" ? (
					<circle
						cx="10"
						cy="10"
						r={radius}
						fill="none"
						strokeWidth="1.5"
						strokeLinecap="round"
						strokeDasharray={circumference}
						strokeDashoffset={circumference * (1 - (share ?? 0.3))}
						className={cn(
							summary.kind === "done" ? "stroke-status-ready" : "stroke-foreground",
							share === null
								? "origin-center motion-safe:animate-spin"
								: "transition-[stroke-dashoffset] duration-(--duration-slow) ease-linear",
						)}
					/>
				) : null}
			</svg>
			<UploadsGlyph summary={summary} className="size-2.5" />
		</span>
	);
}

/* The queue: one row per upload, newest last. A finished row links to its
   video and follows it (Encoding, then Ready). */
export function UploadsPopover({
	open,
	onOpenChange,
	trigger,
	summary,
	side = "right",
	align = "end",
	portalRoot,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/* The control that opens it (the sidebar row, the header ring key). */
	trigger: ReactElement;
	summary: UploadsSummary;
	side?: "right" | "bottom" | "top";
	align?: "start" | "end";
	/* Inside a modal sheet (the phone sidebar), portal into it. */
	portalRoot?: HTMLElement | null;
}) {
	const { cancel, dismiss, clearFinished } = useUploadQueue();
	const [confirming, setConfirming] = useState<UploadQueueItem | null>(null);
	const settled = summary.items.some((item) => !isUploadActive(item) && item.state !== "failed");

	const requestCancel = (item: UploadQueueItem) => {
		if (item.state === "failed") {
			dismiss(item.id);
			return;
		}
		if (item.sizeBytes > CONFIRM_CANCEL_BYTES && item.state !== "queued") {
			setConfirming(item);
			return;
		}
		cancel(item.id);
	};

	return (
		<>
			<Popover open={open} onOpenChange={onOpenChange}>
				<PopoverTrigger render={trigger} />
				<PopoverContent
					side={side}
					align={align}
					sideOffset={8}
					portalRoot={portalRoot}
					sheetOnMobile
					sheetTitle="Uploads"
					aria-label="Uploads"
					className="flex w-90 flex-col overflow-clip rounded-xl p-0 shadow-(--elevation-2)"
				>
					<header className="flex h-10 shrink-0 items-center gap-3 px-3 max-md:hidden">
						<h2 className="min-w-0 flex-1 truncate text-regular font-semibold text-foreground">Uploads</h2>
						{settled ? (
							<Button variant="ghost" size="xs" onClick={clearFinished}>
								Clear done
							</Button>
						) : null}
					</header>
					{summary.items.length === 0 ? (
						<p className="px-3 pb-3 text-regular text-muted-foreground max-md:px-4">Nothing uploading.</p>
					) : (
						<ul className="flex max-h-96 flex-col overflow-y-auto overscroll-contain pb-1 max-md:max-h-[70dvh]">
							{summary.items.map((item) => (
								<UploadRow
									key={item.id}
									item={item}
									status={item.videoId ? summary.statuses.get(item.videoId) : undefined}
									onCancel={requestCancel}
									onOpenVideo={() => onOpenChange(false)}
								/>
							))}
						</ul>
					)}
				</PopoverContent>
			</Popover>
			<ConfirmDialog
				open={confirming !== null}
				onOpenChange={(next) => {
					if (!next) setConfirming(null);
				}}
				title="Cancel this upload?"
				description="What’s been sent so far is thrown away, and the video this upload created is removed from its folder."
				subject={
					confirming ? (
						<ConfirmSubject
							title={confirming.title}
							meta={`${confirming.fileName} · ${formatBytes(confirming.sizeBytes)}`}
						/>
					) : null
				}
				confirmLabel="Cancel upload"
				cancelLabel="Keep uploading"
				tone="destructive"
				onConfirm={() => {
					if (confirming) cancel(confirming.id);
					setConfirming(null);
				}}
			/>
		</>
	);
}

function detailLine(item: UploadQueueItem): ReactNode {
	const progress = item.progress;
	switch (item.state) {
		case "queued":
			return `Waiting · ${formatBytes(item.sizeBytes)}`;
		case "starting":
			return formatBytes(item.sizeBytes);
		case "uploading":
			if (!progress) return formatBytes(item.sizeBytes);
			return [
				`${formatBytes(progress.uploadedBytes)} of ${formatBytes(progress.totalBytes)}`,
				progress.bytesPerSecond > 0 ? formatBitrate(progress.bytesPerSecond) : null,
				formatEta(progress.etaSeconds),
			]
				.filter(Boolean)
				.join(" · ");
		case "finishing":
			return formatBytes(item.sizeBytes);
		case "failed":
			return item.error ?? "Upload failed";
		default:
			return null;
	}
}

function UploadRow({
	item,
	status,
	onCancel,
	onOpenVideo,
}: {
	item: UploadQueueItem;
	status: VideoStatus | undefined;
	onCancel: (item: UploadQueueItem) => void;
	onOpenVideo: () => void;
}) {
	const { retry } = useUploadQueue();
	const folderName = useQuery({
		...folderQueryOptions(item.folderId),
		enabled: false,
		select: (data) => data.folder.name,
	}).data;
	const active = isUploadActive(item);
	const bytesMoving = item.state === "uploading" && item.progress !== null;
	const percent = item.progress ? Math.floor(item.progress.fraction * 100) : null;
	const detail = detailLine(item);
	const failed = item.state === "failed";
	const finished = item.state === "done" && item.teamSlug !== null && item.videoId !== null;

	const name = (
		<span className="flex min-w-0 items-baseline gap-2">
			<span className="min-w-0 truncate text-regular font-medium text-foreground" title={item.fileName}>
				{item.title}
			</span>
			{folderName ? (
				<span className="shrink-0 truncate text-mini text-muted-foreground">{folderName}</span>
			) : null}
		</span>
	);

	return (
		<li className="group/upload relative flex min-h-13 flex-col justify-center gap-1 px-3 py-2 max-md:px-4 hover:bg-state-hover has-focus-visible:bg-state-hover">
			<div className="flex min-w-0 items-center gap-2">
				{finished && item.teamSlug && item.videoId ? (
					<Link
						to="/t/$teamSlug/v/$videoId"
						params={{ teamSlug: item.teamSlug, videoId: item.videoId }}
						onClick={onOpenVideo}
						className="flex min-w-0 flex-1 outline-none after:absolute after:inset-0"
					>
						{name}
					</Link>
				) : (
					<div className="flex min-w-0 flex-1">{name}</div>
				)}
				{finished ? (
					<MediaStatusLabel
						showReady
						state={
							status === "ready"
								? { kind: "ready" }
								: status === "failed"
									? { kind: "failed", message: null }
									: { kind: "encoding" }
						}
					/>
				) : percent !== null && bytesMoving ? (
					<span className="shrink-0 text-mini text-muted-foreground tabular-nums">{percent}%</span>
				) : null}
				{failed ? (
					<KeyTooltip label="Retry">
						<Button
							variant="ghost"
							size="icon-xs"
							aria-label={`Retry ${item.title}`}
							className="relative z-10"
							onClick={() => retry(item.id)}
						>
							<ArrowClockwiseIcon />
						</Button>
					</KeyTooltip>
				) : null}
				{active || failed ? (
					<KeyTooltip label={failed ? "Discard" : "Cancel upload"}>
						<Button
							variant="ghost"
							size="icon-xs"
							aria-label={failed ? `Discard ${item.title}` : `Cancel ${item.title}`}
							className="relative z-10 opacity-0 group-hover/upload:opacity-100 group-focus-within/upload:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
							onClick={() => onCancel(item)}
						>
							<XIcon />
						</Button>
					</KeyTooltip>
				) : null}
			</div>
			{detail ? (
				<span
					className={cn(
						"truncate text-mini tabular-nums",
						failed ? "text-destructive-ink" : "text-muted-foreground",
					)}
					title={failed ? (item.error ?? undefined) : undefined}
				>
					{detail}
				</span>
			) : null}
			{item.state === "uploading" || item.state === "starting" || item.state === "finishing" ? (
				<ProgressLine value={bytesMoving ? (item.progress?.fraction ?? null) : null} />
			) : null}
		</li>
	);
}
