import type { ReactNode } from "react";
import { StatusDot } from "#/components/kit/status.tsx";
import { type Property, PropertyList } from "#/components/molecules/property-list.tsx";
import { WORKFLOW_LABEL, WORKFLOW_TONE } from "#/components/molecules/review/review-status-menu.tsx";
import { Button } from "#/components/ui/button.tsx";
import { versionLabel } from "#/lib/queries/video.ts";
import type { Video } from "#shared/contract.ts";
import { isPhoto } from "#shared/photos.ts";
import { formatDuration } from "#shared/timecode.ts";
import { FILE_LABEL, fileNote } from "./download-menu.tsx";
import { formatDateTime } from "./format.ts";

/* The side panel's Info tab:
   everything about the file that used to sit under the player. Review
   (status, version, who uploaded it), File (what it is), then the footage
   it links to, its quality checks and its shots (info-sections.tsx). No
   download keys: the header owns Download. */

/* A frame size by its common name, measured on both sides so a vertical
   1080 × 1920 clip is HD and a 3840 × 1600 scope frame is still 4K. */
function sizeClass(width: number, height: number) {
	const long = Math.max(width, height);
	const short = Math.min(width, height);
	if (long >= 3840 || short >= 2160) return "4K";
	if (long >= 2560 || short >= 1440) return "1440p";
	if (long >= 1920 || short >= 1080) return "1080p";
	if (long >= 1280 || short >= 720) return "720p";
	return `${short}p`;
}

/* The original's own size when the uploader probed it; otherwise what Mux
   reports, which is the encoded copy. */
function resolutionLabel(video: Video) {
	const width = video.source.width ?? video.width;
	const height = video.source.height ?? video.height;
	if (!width || !height) return null;
	return `${width} × ${height} (${sizeClass(width, height)})`;
}

/* What the stream plays up to: the encoded rendition, not the tier asked
   for (a 1080p original encoded at the 4K tier still plays at 1080p). */
function encodeLabel(video: Video) {
	if (!video.width || !video.height) return video.resolutionTier === "2160p" ? "Up to 4K" : "Up to 1080p";
	return `Up to ${sizeClass(video.width, video.height)}`;
}

export function InfoSection({
	title,
	id,
	accessory,
	children,
}: {
	title: string;
	id?: string;
	accessory?: ReactNode;
	children: ReactNode;
}) {
	return (
		<section id={id} aria-label={title} className="flex scroll-mt-4 flex-col gap-1">
			<div className="flex min-h-7 items-center justify-between gap-2">
				<h3 className="text-small font-semibold">{title}</h3>
				{accessory}
			</div>
			{children}
		</section>
	);
}

export function InfoPanel({
	video,
	versionCount,
	durationSeconds,
	onCompare,
	seenBy,
	footage,
	extra,
}: {
	video: Video;
	versionCount: number;
	durationSeconds: number | null;
	onCompare?: () => void;
	/** Who has watched it (SeenBySection). */
	seenBy?: ReactNode;
	/** Source footage / Used in. */
	footage?: ReactNode;
	/** After the footage: quality checks and the shots strip. */
	extra?: ReactNode;
}) {
	const isCut = video.kind === "cut";
	const review: Property[] = [
		...(isCut
			? [
					{
						label: "Status",
						value: (
							<span className="inline-flex items-center gap-1.5">
								<StatusDot tone={WORKFLOW_TONE[video.workflowStatus]} className="size-2" />
								{WORKFLOW_LABEL[video.workflowStatus]}
							</span>
						),
					},
					{
						label: "Version",
						value: `${versionLabel(video)} of ${versionCount}`,
						action:
							onCompare && versionCount > 1 ? (
								<Button variant="ghost" size="xs" onClick={onCompare}>
									Compare…
								</Button>
							) : undefined,
					},
				]
			: [{ label: "Kind", value: "Raw clip" }]),
		{ label: "Uploaded", value: `${video.uploadedBy.name} · ${formatDateTime(video.createdAt)}` },
	];
	const resolution = resolutionLabel(video);
	const file: Property[] = [
		...(isPhoto(video.codec) ? [] : [{ label: "Duration", value: formatDuration(durationSeconds) ?? "—" }]),
		...(resolution ? [{ label: "Resolution", value: resolution }] : []),
		...(video.frameRate ? [{ label: "Frame rate", value: `${Number(video.frameRate.toFixed(3))} fps` }] : []),
		...(video.codec ? [{ label: "Codec", value: video.codec, mono: true }] : []),
		...(video.source.filename ? [{ label: "File name", value: video.source.filename, mono: true }] : []),
		{ label: FILE_LABEL.source, value: fileNote(video.source) },
		...(video.proxy.status !== "missing" ? [{ label: FILE_LABEL.proxy, value: fileNote(video.proxy) }] : []),
		...(video.status === "ready" && !isPhoto(video.codec)
			? [{ label: "Encode", value: encodeLabel(video) }]
			: []),
	];

	return (
		<div data-slot="info-panel" className="flex flex-col gap-5 px-4 py-4">
			<InfoSection title="Review">
				<PropertyList items={review} />
				{seenBy}
			</InfoSection>
			<InfoSection title="File">
				{video.description ? (
					<p className="pb-1 text-small whitespace-pre-wrap text-muted-foreground">{video.description}</p>
				) : null}
				<PropertyList items={file} />
			</InfoSection>
			{footage}
			{extra}
		</div>
	);
}
