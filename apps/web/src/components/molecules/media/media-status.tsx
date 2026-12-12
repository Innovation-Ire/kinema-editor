import { UploadIcon } from "#/components/icons/icons.tsx";
import { PixelStatusGlyph } from "#/components/ui/pixel-status-glyph.tsx";
import { isUploadActive, type UploadQueueItem, useUploadForVideo } from "#/lib/upload/queue-store.ts";
import { cn } from "#/lib/utils.ts";
import type { Video } from "#shared/contract.ts";
import "./media.css";

/* Where a video's files are, said one way everywhere (principle 15): the
   card's chip, the table's Status cell, the home rows, the uploads popover
   and the sidebar's upload row all draw these glyphs and words.

   - Uploading: the upload glyph and "Uploading 42%" (no percent until
     bytes move), plus a 2px ProgressLine.
   - Encoding: the working pixel glyph and "Encoding" (Mux is making the
     review copy).
   - Failed: the failed pixel glyph and "Failed".
   - Ready: nothing on a card; "Ready" with a check where a column needs a
     word. */

export type MediaState =
	| { kind: "ready" }
	/* fraction: 0..1 once bytes move, null before. */
	| { kind: "uploading"; fraction: number | null }
	| { kind: "encoding" }
	| { kind: "failed"; message: string | null };

type StatusVideo = Pick<Video, "status" | "errorMessage" | "source" | "proxy">;

/** This tab's in-flight upload for the video, if any. */
export function useLocalUpload(videoId: string) {
	const item = useUploadForVideo(videoId);
	return item && isUploadActive(item) ? item : null;
}

export function mediaState(video: StatusVideo, local: UploadQueueItem | null): MediaState {
	if (video.status === "failed") return { kind: "failed", message: video.errorMessage };
	if (local || video.status === "uploading") {
		const fraction = local?.progress
			? local.progress.fraction
			: (video.source.uploadedFraction ?? video.proxy.uploadedFraction ?? null);
		return { kind: "uploading", fraction };
	}
	if (video.status === "processing") return { kind: "encoding" };
	return { kind: "ready" };
}

/** A video's state, with this tab's live upload numbers when it's the uploader. */
export function useMediaState(video: StatusVideo & Pick<Video, "id">): MediaState {
	return mediaState(video, useLocalUpload(video.id));
}

export function mediaStateLabel(state: MediaState): string {
	switch (state.kind) {
		case "uploading":
			return state.fraction === null ? "Uploading" : `Uploading ${Math.floor(state.fraction * 100)}%`;
		case "encoding":
			return "Encoding";
		case "failed":
			return "Failed";
		case "ready":
			return "Ready";
	}
}

/* 12px, beside text-mini or text-micro. */
export function MediaStatusGlyph({ state, className }: { state: MediaState; className?: string }) {
	switch (state.kind) {
		case "uploading":
			return <UploadIcon aria-hidden className={cn("size-3 shrink-0", className)} />;
		case "encoding":
			return <PixelStatusGlyph status="working" className={cn("shrink-0 text-info", className)} />;
		case "failed":
			return <PixelStatusGlyph status="failed" className={cn("shrink-0 text-destructive", className)} />;
		case "ready":
			return <PixelStatusGlyph status="done" className={cn("shrink-0 text-status-ready", className)} />;
	}
}

/* On a thumbnail: the duration chip's look (black at 60%, white micro
   text) with the glyph first. Only for a state that isn't ready. */
export function MediaStatusChip({ state, className }: { state: MediaState; className?: string }) {
	if (state.kind === "ready") return null;
	return (
		<span
			title={state.kind === "failed" ? (state.message ?? undefined) : undefined}
			className={cn(
				"inline-flex h-4.5 max-w-full items-center gap-1 rounded-xs bg-black/60 px-1.5 text-micro font-medium whitespace-nowrap text-white tabular-nums",
				state.kind === "failed" && "text-destructive-ink",
				className,
			)}
		>
			<MediaStatusGlyph state={state} className={state.kind === "uploading" ? "text-white" : undefined} />
			<span className="truncate">{mediaStateLabel(state)}</span>
		</span>
	);
}

/* In a row: glyph and word in text-mini. `ready` hides the Ready word
   unless asked for (a Status column wants it, a recent row doesn't). */
export function MediaStatusLabel({
	state,
	showReady = false,
	className,
}: {
	state: MediaState;
	showReady?: boolean;
	className?: string;
}) {
	if (state.kind === "ready" && !showReady) return null;
	return (
		<span
			title={state.kind === "failed" ? (state.message ?? undefined) : undefined}
			className={cn(
				"inline-flex min-w-0 items-center gap-1.5 text-mini whitespace-nowrap tabular-nums",
				state.kind === "failed" ? "text-destructive-ink" : "text-muted-foreground",
				className,
			)}
		>
			<MediaStatusGlyph state={state} />
			<span className="truncate">{mediaStateLabel(state)}</span>
		</span>
	);
}

/* The 2px line under an upload: foreground on foreground/10 (white on
   white/20 over a picture). Determinate once bytes move, scaling from the
   left over 300ms linear so jumps between progress events glide; before
   that, a 30% segment slides (media.css). Never a determinate bar
   without real bytes. Decorative: the words beside it carry the number. */
export function ProgressLine({
	value,
	tone = "default",
	className,
}: {
	/* 0..1, or null before bytes move. */
	value: number | null;
	tone?: "default" | "on-media";
	className?: string;
}) {
	const share = value === null ? null : Math.min(1, Math.max(0, value));
	return (
		<div
			data-progress-line={share === null ? "indeterminate" : "determinate"}
			aria-hidden
			className={cn(
				"relative h-0.5 w-full overflow-clip",
				tone === "on-media" ? "bg-white/20" : "bg-foreground/10",
				className,
			)}
		>
			<div
				data-progress-fill
				className={cn(
					"absolute inset-y-0 left-0 origin-left",
					tone === "on-media" ? "bg-white" : "bg-foreground",
					share === null
						? "w-[30%]"
						: "w-full transition-[scale] duration-(--duration-slow) ease-linear motion-reduce:transition-none",
				)}
				style={share === null ? undefined : { scale: `${share} 1` }}
			/>
		</div>
	);
}
