import { useState } from "react";
import { DownloadIcon } from "#/components/icons/icons.tsx";
import { Button } from "#/components/ui/button.tsx";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuTrigger,
} from "#/components/ui/dropdown-menu.tsx";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import { toastApiError } from "#/lib/api-errors.ts";
import { fetchDownload } from "#/lib/queries/video.ts";
import type { FileRole, Video, VideoFile } from "#shared/contract.ts";
import { formatBytes } from "./format.ts";

/* Downloads come straight from R2 on a short-lived signed URL. A video has
   up to two files: the original and the smaller review copy. */

export const FILE_LABEL: Record<FileRole, string> = { source: "Original", proxy: "Review copy" };

export function fileNote(file: VideoFile) {
	switch (file.status) {
		case "ready":
			return formatBytes(file.sizeBytes);
		case "uploading":
			return file.uploadedFraction === null
				? "Uploading…"
				: `Uploading · ${Math.round(file.uploadedFraction * 100)}%`;
		case "failed":
			return "Upload failed";
		case "missing":
			return "Not uploaded";
	}
}

/** Starts a download of one of the video's files; reports failures as a toast. */
export function useDownload(videoId: string) {
	const [pendingRole, setPendingRole] = useState<FileRole | null>(null);
	const start = async (role: FileRole) => {
		setPendingRole(role);
		try {
			const { url } = await fetchDownload(videoId, role);
			window.location.assign(url);
		} catch (error) {
			toastApiError("Couldn’t start the download", error);
		} finally {
			setPendingRole(null);
		}
	};
	return { start, pendingRole };
}

/** The header's Download key (an icon) and its menu of files. */
export function DownloadMenu({ video, portalRoot }: { video: Video; portalRoot?: HTMLElement | null }) {
	const { start, pendingRole } = useDownload(video.id);
	const files = [video.source, video.proxy];
	const anyReady = files.some((file) => file.status === "ready");

	return (
		<DropdownMenu>
			<KeyTooltip label="Download">
				<DropdownMenuTrigger
					render={
						<Button
							variant="secondary"
							size="icon-sm"
							aria-label="Download"
							disabled={!anyReady}
							aria-busy={pendingRole !== null || undefined}
						/>
					}
				>
					<DownloadIcon />
				</DropdownMenuTrigger>
			</KeyTooltip>
			<DropdownMenuContent align="end" className="min-w-60" portalRoot={portalRoot}>
				<DropdownMenuGroup>
					<DropdownMenuLabel>Download</DropdownMenuLabel>
					{files.map((file) => (
						<DropdownMenuItem
							key={file.role}
							disabled={file.status !== "ready" || pendingRole !== null}
							onClick={() => void start(file.role)}
						>
							<DownloadIcon />
							<span className="flex min-w-0 flex-1 flex-col">
								<span>{FILE_LABEL[file.role]}</span>
								{file.filename ? (
									<span className="truncate text-mini text-muted-foreground">{file.filename}</span>
								) : null}
							</span>
							<span className="ml-3 shrink-0 text-mini text-muted-foreground tabular-nums">
								{fileNote(file)}
							</span>
						</DropdownMenuItem>
					))}
				</DropdownMenuGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
