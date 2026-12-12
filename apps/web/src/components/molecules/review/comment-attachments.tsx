import { FileIcon, FilmStripIcon, XIcon } from "#/components/icons/icons.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import type { PendingAttachment } from "#/lib/queries/attachments.ts";
import { useAttachmentUrls } from "#/lib/queries/attachments.ts";
import { formatBytes } from "#/lib/upload/format.ts";
import { cn } from "#/lib/utils.ts";
import type { CommentAttachment } from "#shared/contract.ts";

/* Files on a comment, under its text: images as 64px-high thumbnails at
   their own aspect (48–128px wide), PDFs and clips as one-line chips.
   Each opens in a new tab (the browser's own viewer; a clip never plays in
   the panel). URLs are signed and fetched once per video
   (useAttachmentUrls); until they arrive a tile is a skeleton in its final
   shape. */

const THUMB_HEIGHT = 64;

function thumbWidth(attachment: Pick<CommentAttachment, "width" | "height">) {
	const ratio = attachment.width && attachment.height ? attachment.width / attachment.height : 16 / 9;
	return Math.round(Math.min(128, Math.max(48, THUMB_HEIGHT * ratio)));
}

function KindIcon({ kind, className }: { kind: CommentAttachment["kind"]; className?: string }) {
	return kind === "video" ? (
		<FilmStripIcon aria-hidden className={className} />
	) : (
		<FileIcon aria-hidden className={className} />
	);
}

export function CommentAttachments({
	videoId,
	attachments,
}: {
	videoId: string;
	attachments: readonly CommentAttachment[];
}) {
	const urls = useAttachmentUrls(
		videoId,
		attachments.map((a) => a.id),
	);
	const images = attachments.filter((a) => a.kind === "image");
	const files = attachments.filter((a) => a.kind !== "image");
	return (
		<div className="flex flex-col gap-1">
			{images.length > 0 ? (
				<div className="flex flex-wrap gap-1">
					{images.map((image) => {
						const url = urls?.get(image.id)?.url;
						const style = { width: thumbWidth(image), height: THUMB_HEIGHT };
						return url ? (
							<a
								key={image.id}
								href={url}
								target="_blank"
								rel="noopener noreferrer"
								title={image.filename}
								aria-label={`Open ${image.filename}`}
								className="block shrink-0 overflow-clip rounded-sm bg-muted outline outline-1 -outline-offset-1 outline-(--media-outline)"
								style={style}
							>
								<img
									src={url}
									alt={image.filename}
									loading="lazy"
									decoding="async"
									className="size-full object-cover"
								/>
							</a>
						) : (
							<Skeleton key={image.id} className="shrink-0 rounded-sm" style={style} />
						);
					})}
				</div>
			) : null}
			{files.map((file) => {
				const url = urls?.get(file.id)?.url ?? undefined;
				return (
					<a
						key={file.id}
						href={url}
						target="_blank"
						rel="noopener noreferrer"
						aria-disabled={url ? undefined : true}
						className={cn(
							"inline-flex h-6 w-fit max-w-full items-center gap-1 rounded-sm bg-muted px-1.5 text-mini text-foreground transition-[background-color] duration-(--duration-fast) ease-out hover:bg-state-hover",
							!url && "pointer-events-none text-muted-foreground",
						)}
					>
						<KindIcon kind={file.kind} className="size-3 shrink-0" />
						<span className="min-w-0 truncate">{file.filename}</span>
						<span className="shrink-0 text-muted-foreground tabular-nums">{formatBytes(file.sizeBytes)}</span>
					</a>
				);
			})}
		</div>
	);
}

/** The composer's tray of files on their way: a thumbnail or icon, the name, progress, remove. */
export function PendingAttachmentChips({
	items,
	onRemove,
}: {
	items: readonly PendingAttachment[];
	onRemove: (localId: string) => void;
}) {
	if (items.length === 0) return null;
	return (
		<ul aria-label="Attachments" className="flex flex-wrap gap-1 px-2 pt-1">
			{items.map((item) => (
				<li
					key={item.localId}
					className="inline-flex h-6 max-w-full items-center gap-1 rounded-sm bg-muted pl-0.5 text-mini text-foreground"
				>
					{item.previewUrl ? (
						<img src={item.previewUrl} alt="" className="size-5 shrink-0 rounded-xs object-cover" />
					) : (
						<KindIcon kind={item.kind} className="ml-1 size-3 shrink-0" />
					)}
					<span className="max-w-40 min-w-0 truncate">{item.filename}</span>
					<span
						className={cn(
							"shrink-0 tabular-nums",
							item.status === "failed" ? "text-destructive" : "text-muted-foreground",
						)}
					>
						{item.status === "uploading"
							? `${Math.round(item.progress * 100)}%`
							: item.status === "failed"
								? "Failed"
								: formatBytes(item.sizeBytes)}
					</span>
					<Button
						type="button"
						variant="ghost"
						size="icon-2xs"
						aria-label={`Remove ${item.filename}`}
						className="mr-0.5"
						onClick={() => onRemove(item.localId)}
					>
						<XIcon />
					</Button>
				</li>
			))}
		</ul>
	);
}
