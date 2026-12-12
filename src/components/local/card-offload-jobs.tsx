// Card offloads in the sidebar's Local section (Kinema Desktop): one row per
// card being copied, verified or uploaded, with a short status, and a sheet
// with the details. "Safe to eject" appears only when the desktop app reports
// every file copied and verified; a mismatch or a problem says so plainly and
// never reads as safe.
import { Link } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import { CheckCircleIcon, HardDrivesIcon, UploadIcon, WarningCircleIcon } from "#/components/icons/icons.tsx";
import {
	SheetDialogBody,
	SheetDialogContent,
	SheetDialogFooter,
	SheetDialogHeader,
} from "#/components/kit/sheet-dialog.tsx";
import {
	DIALOG_CANCEL_BUTTON_CLASS,
	DIALOG_PRIMARY_BUTTON_CLASS,
} from "#/components/kit/sheet-dialog-classes.ts";
import { STATUS_TONE_CLASS, type StatusTone, TONE_INK_CLASS } from "#/components/kit/status-tone.ts";
import { videoPath } from "#/components/shell/paths.ts";
import { SIDEBAR_GLYPH, SIDEBAR_ROW, SIDEBAR_ROW_ACTIVE } from "#/components/shell/sidebar-chrome.ts";
import { Button } from "#/components/ui/button.tsx";
import { Dialog } from "#/components/ui/dialog.tsx";
import { Progress } from "#/components/ui/progress.tsx";
import {
	useCancelOffload,
	useEjectCard,
	useForgetOffload,
	useOffloadState,
	useResumeOffload,
	useRetryOffloadUploads,
} from "#/lib/queries/card-offload.ts";
import type { OffloadJob, OffloadProgress, OffloadUpload } from "#/lib/queries/local.ts";
import { formatBytes, formatEta } from "#/lib/upload/format.ts";
import { cn } from "#/lib/utils.ts";

type JobSummary = { label: string; tone: StatusTone; Icon: typeof HardDrivesIcon };

const percent = (progress: OffloadProgress) =>
	progress.bytesTotal > 0 ? Math.floor((progress.bytesDone / progress.bytesTotal) * 100) : 0;

const isActive = (job: OffloadJob) => job.phase === "copying" || job.phase === "verifying";

/** The row's few words: what the card is doing, or what went wrong. */
export function jobSummary(job: OffloadJob): JobSummary {
	if (job.mismatches.length > 0 || job.problem?.code === "mismatch")
		return { label: "Mismatch", tone: "error", Icon: WarningCircleIcon };
	if (job.problem?.code === "card_removed")
		return { label: "Card removed", tone: "warn", Icon: WarningCircleIcon };
	if (job.phase === "failed") return { label: "Failed", tone: "error", Icon: WarningCircleIcon };
	if (job.phase === "paused") return { label: "Paused", tone: "warn", Icon: HardDrivesIcon };
	if (job.phase === "copying")
		return { label: `Copying ${percent(job.copy)}%`, tone: "neutral", Icon: HardDrivesIcon };
	if (job.phase === "verifying")
		return { label: `Verifying ${percent(job.verify)}%`, tone: "neutral", Icon: HardDrivesIcon };
	if (job.safeToEject && job.cardPresent && !job.ejected)
		return { label: "Safe to eject", tone: "ok", Icon: CheckCircleIcon };
	const { total, done, skipped, failed } = job.uploads;
	const finished = done + skipped;
	if (failed > 0) return { label: "Upload failed", tone: "error", Icon: WarningCircleIcon };
	if (total > 0 && finished < total)
		return { label: `Uploading ${finished}/${total}`, tone: "neutral", Icon: UploadIcon };
	return { label: total > 0 ? "Uploaded" : "Verified", tone: "ok", Icon: CheckCircleIcon };
}

/** One sidebar row per offload; clicking it opens the details. */
export function CardOffloadRows({ teamSlug }: { teamSlug: string }) {
	const offload = useOffloadState();
	const [openId, setOpenId] = useState<string | null>(null);
	const jobs = offload.data?.jobs ?? [];
	const open = jobs.find((job) => job.id === openId) ?? null;
	return (
		<>
			{jobs.map((job) => {
				const summary = jobSummary(job);
				return (
					<Button
						key={job.id}
						variant="ghost"
						size={null}
						title={job.copyRoot}
						aria-haspopup="dialog"
						onClick={() => setOpenId(job.id)}
						className={cn(
							SIDEBAR_ROW,
							"justify-start font-normal outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus-ring",
							openId === job.id && SIDEBAR_ROW_ACTIVE,
						)}
					>
						<summary.Icon
							className={cn(
								SIDEBAR_GLYPH,
								summary.tone === "neutral"
									? "text-muted-foreground"
									: [STATUS_TONE_CLASS[summary.tone], "text-(--tone)"],
							)}
						/>
						<span className="min-w-0 flex-1 truncate text-left">{job.cardName}</span>
						<span
							className={cn(
								"shrink-0 text-micro tabular-nums",
								summary.tone === "neutral"
									? "text-muted-foreground"
									: [STATUS_TONE_CLASS[summary.tone], TONE_INK_CLASS],
							)}
						>
							{summary.label}
						</span>
					</Button>
				);
			})}
			{open ? <CardOffloadSheet job={open} teamSlug={teamSlug} onClose={() => setOpenId(null)} /> : null}
		</>
	);
}

function CardOffloadSheet({
	job,
	teamSlug,
	onClose,
}: {
	job: OffloadJob;
	teamSlug: string;
	onClose: () => void;
}) {
	const cancel = useCancelOffload();
	const resume = useResumeOffload();
	const retry = useRetryOffloadUploads();
	const eject = useEjectCard();
	const forget = useForgetOffload();
	const { uploads } = job;
	const retryable = uploads.items.some((item) => item.status === "failed" || item.status === "blocked");
	const canEject = job.safeToEject && job.cardPresent && !job.ejected;
	const canResume = (job.phase === "paused" || job.phase === "failed") && job.cardPresent;
	const finishedUploads = uploads.done + uploads.skipped;

	return (
		<Dialog
			open
			onOpenChange={(next) => {
				if (!next) onClose();
			}}
		>
			<SheetDialogContent width="lg">
				<SheetDialogHeader
					title={job.cardName}
					description={`${job.layoutName} · ${job.folder.name} · ${job.copyRoot}`}
				/>
				<SheetDialogBody>
					<EjectState job={job} />
					{job.problem && job.problem.code !== "mismatch" ? (
						<Notice
							tone={
								job.problem.code === "card_removed" || job.problem.code === "cancelled" ? "warn" : "error"
							}
						>
							<span className="font-medium">{job.problem.message}</span>
							{job.problem.path ? <span className="block truncate text-mini">{job.problem.path}</span> : null}
						</Notice>
					) : null}
					{job.mismatches.length > 0 ? (
						<Notice tone="error">
							<span className="font-medium">
								{job.mismatches.length} {job.mismatches.length === 1 ? "file doesn’t" : "files don’t"} match
								the card. The copy isn’t safe; keep the card.
							</span>
							<ul className="mt-1.5 flex flex-col gap-1">
								{job.mismatches.map((mismatch) => (
									<li key={mismatch.path} className="min-w-0">
										<span className="block truncate font-medium">{mismatch.path}</span>
										<span className="block truncate font-mono text-mini">
											card {mismatch.expected.slice(0, 16)}… · copy {mismatch.actual.slice(0, 16)}…
										</span>
									</li>
								))}
							</ul>
						</Notice>
					) : null}
					<ProgressBlock title="Copy" progress={job.copy} active={job.phase === "copying"} />
					<ProgressBlock title="Verify" progress={job.verify} active={job.phase === "verifying"} />
					<section aria-label="Uploads" className="flex flex-col gap-2">
						<div className="flex items-baseline justify-between gap-3">
							<h3 className="text-small font-medium text-foreground">Upload</h3>
							<span className="text-mini text-muted-foreground tabular-nums">
								{uploads.started
									? `${finishedUploads} of ${uploads.total}${uploads.skipped > 0 ? ` · ${uploads.skipped} already in Kinema` : ""}${uploads.failed > 0 ? ` · ${uploads.failed} failed` : ""}`
									: "Starts when every copy is verified"}
							</span>
						</div>
						{uploads.started && uploads.items.length > 0 ? (
							<ul className="flex flex-col">
								{uploads.items.map((item) => (
									<UploadRow key={item.path} item={item} teamSlug={teamSlug} />
								))}
							</ul>
						) : null}
					</section>
				</SheetDialogBody>
				<SheetDialogFooter
					start={
						isActive(job) ? null : (
							<Button
								type="button"
								variant="ghost"
								size="sm"
								disabled={forget.isPending}
								onClick={() => forget.mutate(job.id, { onSuccess: onClose })}
								className={DIALOG_CANCEL_BUTTON_CLASS}
							>
								Remove from list
							</Button>
						)
					}
				>
					{isActive(job) ? (
						<Button
							type="button"
							variant="destructive"
							size="sm"
							disabled={cancel.isPending}
							onClick={() => cancel.mutate(job.id)}
						>
							Stop
						</Button>
					) : null}
					{retryable ? (
						<Button
							type="button"
							variant="secondary"
							size="sm"
							disabled={retry.isPending}
							onClick={() => retry.mutate(job.id)}
						>
							Retry uploads
						</Button>
					) : null}
					{canResume ? (
						<Button
							type="button"
							variant="primary"
							size="sm"
							disabled={resume.isPending}
							onClick={() => resume.mutate(job.id)}
							className={DIALOG_PRIMARY_BUTTON_CLASS}
						>
							Resume
						</Button>
					) : canEject ? (
						<Button
							type="button"
							variant="primary"
							size="sm"
							disabled={eject.isPending}
							aria-busy={eject.isPending || undefined}
							onClick={() => eject.mutate(job.id)}
							className={DIALOG_PRIMARY_BUTTON_CLASS}
						>
							Eject {job.volumeName}
						</Button>
					) : (
						<Button
							type="button"
							variant="ghost"
							size="sm"
							onClick={onClose}
							className={DIALOG_CANCEL_BUTTON_CLASS}
						>
							Close
						</Button>
					)}
				</SheetDialogFooter>
			</SheetDialogContent>
		</Dialog>
	);
}

/* The one line that matters for the card itself. Safe only on the desktop's
   word (every file copied and verified); otherwise it says to keep it. */
function EjectState({ job }: { job: OffloadJob }) {
	if (job.safeToEject) {
		return (
			<Notice tone="ok">
				<span className="flex items-center gap-2 text-regular font-semibold">
					<CheckCircleIcon className="size-4 shrink-0" />
					{job.ejected ? "Ejected" : "Safe to eject"}
				</span>
				<span className="block">
					All {job.verify.filesTotal} files copied and verified by checksum
					{job.ejected ? "." : job.cardPresent ? ". You can eject the card." : "; the card is already out."}
				</span>
			</Notice>
		);
	}
	if (job.mismatches.length > 0 || job.phase === "failed") return null;
	return (
		<p className="text-small text-muted-foreground">
			Keep the card in until every file is copied and verified.
		</p>
	);
}

function Notice({ tone, children }: { tone: StatusTone; children: ReactNode }) {
	return (
		<div
			role={tone === "error" ? "alert" : "status"}
			className={cn(
				STATUS_TONE_CLASS[tone],
				TONE_INK_CLASS,
				"rounded-lg bg-(--tone)/12 px-3 py-2.5 text-small",
			)}
		>
			{children}
		</div>
	);
}

function ProgressBlock({
	title,
	progress,
	active,
}: {
	title: string;
	progress: OffloadProgress;
	active: boolean;
}) {
	const done = progress.bytesTotal > 0 && progress.bytesDone >= progress.bytesTotal;
	const facts = [
		`${formatBytes(progress.bytesDone)} of ${formatBytes(progress.bytesTotal)}`,
		`${progress.filesDone}/${progress.filesTotal} files`,
		active && progress.bytesPerSecond ? `${formatBytes(progress.bytesPerSecond)}/s` : null,
		active ? formatEta(progress.etaSeconds) : null,
	].filter(Boolean);
	return (
		<section aria-label={title} className="flex flex-col gap-2">
			<div className="flex items-baseline justify-between gap-3">
				<h3 className="text-small font-medium text-foreground">{title}</h3>
				<span className="text-mini text-muted-foreground tabular-nums">
					{done ? "Done" : `${percent(progress)}%`}
				</span>
			</div>
			<Progress value={percent(progress)} aria-label={`${title} progress`} />
			<div className="flex min-w-0 items-baseline justify-between gap-3 text-mini text-muted-foreground tabular-nums">
				<span className="shrink-0">{facts.join(" · ")}</span>
				{active && progress.currentFile ? (
					<span className="min-w-0 truncate font-mono" title={progress.currentFile}>
						{progress.currentFile}
					</span>
				) : null}
			</div>
		</section>
	);
}

function uploadStatus(item: OffloadUpload): { text: string; tone: StatusTone } {
	switch (item.status) {
		case "queued":
			return { text: "Waiting", tone: "neutral" };
		case "checking":
			return { text: "Checking Kinema", tone: "neutral" };
		case "uploading": {
			const stage =
				item.stage === "proxy" ? "Review copy" : item.stage === "source" ? "Original" : "Uploading";
			return {
				text: item.fraction == null ? stage : `${stage} ${Math.floor(item.fraction * 100)}%`,
				tone: "neutral",
			};
		}
		case "done":
			return { text: "Uploaded", tone: "ok" };
		case "skipped":
			return { text: "Already in Kinema", tone: "neutral" };
		case "failed":
			return { text: item.message ?? "Failed", tone: "error" };
		case "blocked":
			return { text: item.message ?? "Blocked", tone: "warn" };
	}
}

function UploadRow({ item, teamSlug }: { item: OffloadUpload; teamSlug: string }) {
	const status = uploadStatus(item);
	const name = item.path.split("/").pop() ?? item.path;
	return (
		<li className="flex min-h-8 min-w-0 items-center gap-3 text-small">
			{item.videoId && teamSlug ? (
				<Link
					to={videoPath(teamSlug, item.videoId)}
					title={item.path}
					className="min-w-0 flex-1 truncate font-mono text-foreground underline decoration-foreground/30 underline-offset-[3px] hover:decoration-foreground"
				>
					{name}
				</Link>
			) : (
				<span title={item.path} className="min-w-0 flex-1 truncate font-mono text-foreground">
					{name}
				</span>
			)}
			<span
				title={item.message ?? undefined}
				className={cn(
					"max-w-1/2 shrink-0 truncate text-mini tabular-nums",
					status.tone === "neutral"
						? "text-muted-foreground"
						: [STATUS_TONE_CLASS[status.tone], TONE_INK_CLASS],
				)}
			>
				{status.text}
			</span>
		</li>
	);
}
