// The ⋯ menu's rows for a video in a folder (MediaCard and MediaTable draw
// the trigger): download, review status, move, resume an interrupted
// upload, delete.
import {
	ArrowRightIcon,
	CheckCircleIcon,
	DownloadIcon,
	IconWeightContext,
	TrashIcon,
	UploadIcon,
} from "#/components/icons/icons.tsx";
import { useLocalUpload } from "#/components/molecules/media/media-status.tsx";
import {
	DropdownMenuItem,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
} from "#/components/ui/dropdown-menu.tsx";
import { type Video, WORKFLOW_STATUSES, type WorkflowStatus } from "#shared/contract.ts";

export type VideoMenuActions = {
	onDownload: (video: Video) => void;
	onWorkflow: (video: Video, status: WorkflowStatus) => void;
	onMove: (video: Video) => void;
	onResume: (video: Video) => void;
	onDelete: (video: Video) => void;
};

export const WORKFLOW_LABELS: Record<WorkflowStatus, string> = {
	review: "In review",
	rework: "Needs changes",
	done: "Approved",
};

/** True when the Worker can hand out a download (original, or the review copy). */
export function canDownload(video: Video) {
	return video.source.status === "ready" || video.proxy.status === "ready";
}

export function VideoMenuItems({
	video,
	canEdit,
	actions,
}: {
	video: Video;
	canEdit: boolean;
	actions: VideoMenuActions;
}) {
	const local = useLocalUpload(video.id);
	const downloadable = canDownload(video);
	/* An upload that stopped in another session: nothing runs here and the
	   original isn't on R2. */
	const resumable = canEdit && local === null && video.source.status !== "ready" && video.status !== "failed";
	return (
		<IconWeightContext value="regular">
			<DropdownMenuItem disabled={!downloadable} onClick={() => actions.onDownload(video)}>
				<DownloadIcon />
				{video.source.status === "ready" || !downloadable ? "Download original" : "Download review copy"}
			</DropdownMenuItem>
			{canEdit && video.kind === "cut" ? (
				<DropdownMenuSub>
					<DropdownMenuSubTrigger>
						<CheckCircleIcon />
						Review status
					</DropdownMenuSubTrigger>
					<DropdownMenuSubContent>
						<DropdownMenuRadioGroup
							value={video.workflowStatus}
							onValueChange={(value: WorkflowStatus) => actions.onWorkflow(video, value)}
						>
							{WORKFLOW_STATUSES.map((status) => (
								<DropdownMenuRadioItem key={status} value={status}>
									{WORKFLOW_LABELS[status]}
								</DropdownMenuRadioItem>
							))}
						</DropdownMenuRadioGroup>
					</DropdownMenuSubContent>
				</DropdownMenuSub>
			) : null}
			{canEdit ? (
				<DropdownMenuItem onClick={() => actions.onMove(video)}>
					<ArrowRightIcon />
					Move to…
				</DropdownMenuItem>
			) : null}
			{resumable ? (
				<DropdownMenuItem onClick={() => actions.onResume(video)}>
					<UploadIcon />
					{video.source.status === "missing" ? "Upload original…" : "Resume upload…"}
				</DropdownMenuItem>
			) : null}
			{canEdit ? (
				<>
					<DropdownMenuSeparator />
					<DropdownMenuItem variant="destructive" onClick={() => actions.onDelete(video)}>
						<TrashIcon />
						{video.versionNumber > 1 ? `Delete v${video.versionNumber}` : "Delete"}
					</DropdownMenuItem>
				</>
			) : null}
		</IconWeightContext>
	);
}
