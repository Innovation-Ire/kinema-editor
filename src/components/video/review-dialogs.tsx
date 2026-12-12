import type { useNavigate } from "@tanstack/react-router";
import { useMemo } from "react";
import { toast } from "sonner";
import { ApiRequestError } from "#/lib/api.ts";
import { toastApiError } from "#/lib/api-errors.ts";
import {
	stackVideos,
	type useDeleteVideo,
	type useReprocessVideo,
	type VideoPageData,
	versionLabel,
} from "#/lib/queries/video.ts";
import { NewLookDialog, type NewLookMode } from "./new-look-dialog.tsx";
import { DeleteDialog, RenameLookDialog, UpgradeDialog } from "./video-dialogs.tsx";

/* The review page's dialogs (video-page.tsx): a new version or look,
   renaming a look, the 4K upgrade and delete. The page owns which one is
   open; this draws them as one memoised element, and after a delete moves
   to the version that takes its place. */

/** The review page's open dialog (a new version or look is its own state). */
export type ReviewDialog = "upgrade" | "delete" | "rename-look";

export function useReviewDialogs({
	data,
	teamSlug,
	storeDuration,
	dialog,
	setDialog,
	newLook,
	setNewLook,
	setUpgradeRequested,
	setOriginalNot4k,
	reprocess,
	deleteVideo,
	navigate,
}: {
	data: VideoPageData;
	teamSlug: string;
	storeDuration: number;
	dialog: ReviewDialog | null;
	setDialog: (dialog: ReviewDialog | null) => void;
	newLook: NewLookMode | null;
	setNewLook: (mode: NewLookMode | null) => void;
	setUpgradeRequested: (requested: boolean) => void;
	setOriginalNot4k: (not4k: boolean) => void;
	reprocess: ReturnType<typeof useReprocessVideo>;
	deleteVideo: ReturnType<typeof useDeleteVideo>;
	navigate: ReturnType<typeof useNavigate>;
}) {
	const { video, versions } = data;
	return useMemo(
		() => (
			<>
				{newLook ? (
					<NewLookDialog
						mode={newLook}
						video={video}
						versions={versions}
						teamSlug={teamSlug}
						onClose={() => setNewLook(null)}
					/>
				) : null}
				{dialog === "rename-look" ? <RenameLookDialog video={video} onClose={() => setDialog(null)} /> : null}
				<UpgradeDialog
					data={data}
					durationSeconds={storeDuration || video.durationSeconds}
					open={dialog === "upgrade"}
					pending={reprocess.isPending}
					onOpenChange={(open) => setDialog(open ? "upgrade" : null)}
					onConfirm={() =>
						reprocess.mutate("2160p", {
							onSuccess: () => {
								setDialog(null);
								setUpgradeRequested(true);
								toast.success("Encoding in 4K. Playback switches over when it’s ready.");
							},
							onError: (error) => {
								if (error instanceof ApiRequestError && error.code === "source_not_4k") {
									setDialog(null);
									setOriginalNot4k(true);
									toast.info("Already at its best quality", { description: error.message });
									return;
								}
								toastApiError("Couldn’t start the 4K encode", error);
							},
						})
					}
				/>
				<DeleteDialog
					data={data}
					open={dialog === "delete"}
					pending={deleteVideo.isPending}
					onOpenChange={(open) => setDialog(open ? "delete" : null)}
					onConfirm={() =>
						deleteVideo.mutate(video, {
							onSuccess: () => {
								setDialog(null);
								/* Another look of this version, else the newest other version. */
								const rest = stackVideos(versions).filter((entry) => entry.id !== video.id);
								const next =
									rest.find((entry) => entry.versionNumber === video.versionNumber && entry.picked) ??
									rest.find((entry) => entry.versionNumber === video.versionNumber) ??
									rest.find((entry) => entry.isHead) ??
									rest.at(-1);
								toast.success(next ? `${versionLabel(video)} deleted` : "Video deleted");
								if (next) {
									void navigate({
										to: "/t/$teamSlug/v/$videoId",
										params: { teamSlug, videoId: next.id },
										replace: true,
									});
								} else {
									void navigate({
										to: "/t/$teamSlug/p/$projectId",
										params: { teamSlug, projectId: video.folderId },
										replace: true,
									});
								}
							},
							onError: (error) => toastApiError("Couldn’t delete the video", error),
						})
					}
				/>
			</>
		),
		[
			newLook,
			dialog,
			storeDuration,
			video,
			versions,
			teamSlug,
			data,
			reprocess.isPending,
			reprocess.mutate,
			deleteVideo.isPending,
			deleteVideo.mutate,
			navigate,
			setDialog,
			setNewLook,
			setUpgradeRequested,
			setOriginalNot4k,
		],
	);
}
