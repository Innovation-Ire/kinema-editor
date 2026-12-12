import { useState } from "react";
import { ConfirmDialog, ConfirmSubject } from "#/components/kit/confirm-dialog.tsx";
import { Input } from "#/components/ui/input.tsx";
import { toastApiError } from "#/lib/api-errors.ts";
import { useUpdateVideo, type VideoPageData, versionLabel } from "#/lib/queries/video.ts";
import { type Video, variantName } from "#shared/contract.ts";
import { formatBytes } from "./format.ts";

/* The video page's confirmations: re-encoding in 4K (from the quality
   menu's "Encode in 4K…"), renaming a look, and deleting a look, a
   version or the video. */

/* Mux storage per minute per month. */
const STORAGE_PER_MINUTE = { "1080p": 0.003, "2160p": 0.0096 } as const;

/**
 * False only when the original's probed size says it has 1080 lines or
 * fewer (its short side, so a vertical 1080 × 1920 clip counts as 1080).
 * An unknown size counts as maybe: the server checks again and answers
 * 409 `source_not_4k`. Video.width/height can't decide it: Mux reports the
 * encoded copy, capped at 1080 on a 1080p encode.
 */
export function originalMayBe4k(video: Video) {
	const { width, height } = video.source;
	return !(width && height && Math.min(width, height) <= 1080);
}

/** A monthly cost that never rounds a short clip down to $0.00. */
function formatMonthly(dollars: number) {
	if (dollars >= 0.01) return `$${dollars.toFixed(2)}`;
	if (dollars >= 0.0001) return `${Number((dollars * 100).toPrecision(2))}¢`;
	return "<$0.01";
}

/** Confirms re-encoding a 1080p video at 4K, with what it costs. */
export function UpgradeDialog({
	data,
	durationSeconds,
	open,
	pending,
	onOpenChange,
	onConfirm,
}: {
	data: VideoPageData;
	durationSeconds: number | null;
	open: boolean;
	pending: boolean;
	onOpenChange: (open: boolean) => void;
	onConfirm: () => void;
}) {
	const { video } = data;
	const monthly = (tier: "1080p" | "2160p") =>
		durationSeconds ? `${formatMonthly((durationSeconds / 60) * STORAGE_PER_MINUTE[tier])} a month` : "—";
	return (
		<ConfirmDialog
			open={open}
			onOpenChange={onOpenChange}
			tone="neutral"
			title="Play this video in 4K?"
			description="Mux re-encodes the original at up to 4K. Nothing is uploaded again, and playback stays at 1080p until the 4K stream is ready, which takes about as long as the first encode."
			subject={
				<ConfirmSubject
					title={video.title}
					meta={[video.source.filename, formatBytes(video.source.sizeBytes)].filter(Boolean).join(" · ")}
				/>
			}
			facts={[
				{ label: "Mux storage now", value: monthly("1080p") },
				{ label: "Mux storage in 4K", value: monthly("2160p") },
				{ label: "Watching in 4K", value: "About 3× the delivery cost" },
			]}
			confirmLabel="Re-encode in 4K"
			pending={pending}
			onConfirm={onConfirm}
		/>
	);
}

/* What deleting this video takes: one look of a version, one version of a
   stack, or the whole video. */
function deleteScope({ video, versions }: VideoPageData) {
	if (video.kind !== "cut") return "video" as const;
	const siblings =
		versions.find((group) => group.versionNumber === video.versionNumber)?.variants.length ?? 1;
	if (siblings > 1) return "look" as const;
	return versions.length > 1 ? ("version" as const) : ("video" as const);
}

export function deleteLabel(data: VideoPageData) {
	switch (deleteScope(data)) {
		case "look":
			return `Delete “${data.video.variant ?? "Unnamed"}”…`;
		case "version":
			return `Delete v${data.video.versionNumber}…`;
		case "video":
			return "Delete video…";
	}
}

/** Confirms deleting this video (one look or version of a cut's stack, or the whole video). */
export function DeleteDialog({
	data,
	open,
	pending,
	onOpenChange,
	onConfirm,
}: {
	data: VideoPageData;
	open: boolean;
	pending: boolean;
	onOpenChange: (open: boolean) => void;
	onConfirm: () => void;
}) {
	const { video } = data;
	const scope = deleteScope(data);
	const isVersion = scope !== "video";
	return (
		<ConfirmDialog
			open={open}
			onOpenChange={onOpenChange}
			title={
				scope === "look"
					? `Delete the look “${video.variant ?? "Unnamed"}”?`
					: scope === "version"
						? `Delete version ${video.versionNumber}?`
						: `Delete “${video.title}”?`
			}
			description={
				scope === "look"
					? `This look, its comments and its files are deleted. The other looks of v${video.versionNumber} stay.`
					: scope === "version"
						? "This version, its comments and its files are deleted. The other versions stay."
						: "The item, its files and its comments move to Recently deleted."
			}
			subject={
				<ConfirmSubject
					title={video.title}
					meta={[
						isVersion ? versionLabel(video) : null,
						video.source.sizeBytes ? formatBytes(video.source.sizeBytes) : null,
						`${video.commentCount} ${video.commentCount === 1 ? "comment" : "comments"}`,
					]
						.filter(Boolean)
						.join(" · ")}
				/>
			}
			footerHint="Restore from Recently deleted within 30 days"
			confirmLabel={
				scope === "look"
					? "Delete look"
					: scope === "version"
						? `Delete v${video.versionNumber}`
						: "Delete video"
			}
			pending={pending}
			onConfirm={onConfirm}
		/>
	);
}

/** Renames this look (the version switcher's "Rename “Grade B”…"). */
export function RenameLookDialog({ video, onClose }: { video: Video; onClose: () => void }) {
	const update = useUpdateVideo();
	const [value, setValue] = useState(video.variant ?? "");
	const trimmed = value.trim();
	const valid = variantName.safeParse(trimmed).success;
	const save = () => {
		if (!valid || trimmed === (video.variant ?? "")) {
			onClose();
			return;
		}
		update.mutate(
			{ video, patch: { variant: trimmed } },
			{
				onSuccess: onClose,
				onError: (error) => toastApiError(`Couldn’t rename “${video.variant ?? "Unnamed"}”`, error),
			},
		);
	};
	return (
		<ConfirmDialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			tone="neutral"
			title="Rename this look"
			description={`A look of ${versionLabel({ versionNumber: video.versionNumber, variant: null })}, up to 60 characters.`}
			confirmLabel="Rename"
			confirmDisabled={!valid}
			pending={update.isPending}
			onConfirm={save}
		>
			<Input
				autoFocus
				aria-label="Look name"
				maxLength={60}
				value={value}
				onChange={(event) => setValue(event.target.value)}
				onFocus={(event) => event.currentTarget.select()}
				onKeyDown={(event) => {
					if (event.key === "Enter") {
						event.preventDefault();
						save();
					}
				}}
			/>
		</ConfirmDialog>
	);
}
