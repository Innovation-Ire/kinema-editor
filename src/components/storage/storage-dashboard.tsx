// The storage dashboard, as sections of Settings → Storage for admins: the usage
// headline above the policy, and where the bytes are below it.
//
// - Usage: StorageSummary over GET /api/storage (every ready file, by
//   class, with this month's cost at today's rates).
// - By folder: the top-level folders, largest first, each opening to the
//   folders below it (GET /api/folders/:id/storage).
// - Largest files: originals and review copies by size, each with a ⋯ to
//   move it between Standard and Infrequent Access or re-hash it, and the
//   job's progress in its row while it runs. The API has no size order, so
//   the list is the team's files sorted here.
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { toast } from "sonner";
import {
	ArrowDownIcon,
	ArrowUpIcon,
	CaretRightIcon,
	DotsThreeIcon,
	FolderIcon,
	ShieldCheckIcon,
} from "#/components/icons/icons.tsx";
import { CardList, CardListFooter, CardRow } from "#/components/kit/card-list.tsx";
import { SettingStatus } from "#/components/kit/setting-status.tsx";
import { type MenuItem, MenuItems } from "#/components/molecules/menu-items.tsx";
import {
	formatMonthly,
	StorageSummary,
	StorageSummarySkeleton,
} from "#/components/molecules/storage/storage-summary.tsx";
import { Section } from "#/components/settings/settings-section.tsx";
import { projectPath, videoPath } from "#/components/shell/paths.ts";
import { PageError } from "#/components/shell/route-states.tsx";
import { Button } from "#/components/ui/button.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "#/components/ui/dropdown-menu.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { toastApiError } from "#/lib/api-errors.ts";
import {
	type StoredFile,
	useMoveFile,
	useStorageJob,
	useStorageReport,
	useStoredFiles,
	useVerifyFile,
} from "#/lib/queries/storage.ts";
import { formatBytes } from "#/lib/upload/format.ts";
import { cn } from "#/lib/utils.ts";
import type { StorageClass } from "#shared/contract.ts";
import type { StorageReport } from "#shared/schemas/storage.ts";

const CLASS_LABELS: Record<StorageClass, string> = {
	Standard: "Standard",
	InfrequentAccess: "Infrequent Access",
};
const LARGEST = 25;

/* The headline, for the top of the page. */
export function StorageOverview() {
	const report = useStorageReport(null);
	return (
		<Section
			title="Usage"
			description="Every ready file the team keeps, and what it costs a month at today’s rates."
		>
			{report.isPending ? (
				<StorageSummarySkeleton />
			) : report.isError ? (
				<PageError error={report.error} retrying={report.isFetching} onRetry={() => void report.refetch()} />
			) : (
				<StorageSummary
					totalBytes={report.data.totals.bytes}
					standardBytes={classBytes(report.data, "Standard")}
					infrequentAccessBytes={classBytes(report.data, "InfrequentAccess")}
					monthlyCost={report.data.cost.totalMonthly}
					note={summaryNote(report.data)}
				/>
			)}
		</Section>
	);
}

function classBytes(report: StorageReport, storageClass: StorageClass) {
	return report.byClass.find((entry) => entry.storageClass === storageClass)?.bytes ?? 0;
}

function summaryNote(report: StorageReport) {
	const proxy = report.byRole.find((entry) => entry.role === "proxy")?.bytes ?? 0;
	const parts = [];
	if (proxy > 0) parts.push(`Review copies ${formatBytes(proxy)}`);
	if (report.pendingJobs > 0)
		parts.push(`${report.pendingJobs} ${report.pendingJobs === 1 ? "move" : "moves"} running`);
	return parts.length > 0 ? parts.join(" · ") : null;
}

/* Folders and files, for under the policy. */
export function StorageBreakdown({ teamSlug }: { teamSlug: string }) {
	return (
		<>
			<FolderBreakdown teamSlug={teamSlug} />
			<LargestFiles teamSlug={teamSlug} />
		</>
	);
}

function FolderBreakdown({ teamSlug }: { teamSlug: string }) {
	const report = useStorageReport(null);
	const folders = report.data?.folders ?? [];
	if (report.isError || (report.data && folders.length === 0)) return null;
	return (
		<Section title="By folder" description="Each folder with everything below it, largest first.">
			<CardList divided>
				{report.isPending ? (
					<RowsSkeleton rows={3} />
				) : (
					folders.map((entry) => (
						<FolderRow key={entry.folder.id} teamSlug={teamSlug} entry={entry} depth={0} />
					))
				)}
			</CardList>
		</Section>
	);
}

type FolderEntry = StorageReport["folders"][number];

function FolderRow({ teamSlug, entry, depth }: { teamSlug: string; entry: FolderEntry; depth: number }) {
	const [open, setOpen] = useState(false);
	const below = useStorageReport(entry.folder.id, { enabled: open });
	const children = below.data?.folders ?? [];
	const hint = [
		entry.standardBytes > 0 ? `${formatBytes(entry.standardBytes)} Standard` : null,
		entry.infrequentAccessBytes > 0 ? `${formatBytes(entry.infrequentAccessBytes)} Infrequent Access` : null,
	]
		.filter(Boolean)
		.join(" · ");
	return (
		<>
			<CardRow
				label={
					<Link
						to={projectPath(teamSlug, entry.folder.id)}
						className="rounded-xs text-foreground outline-none hover:underline focus-visible:outline-2 focus-visible:outline-focus-ring"
					>
						{entry.folder.name}
					</Link>
				}
				hint={hint || `${entry.files} ${entry.files === 1 ? "file" : "files"}`}
				leading={
					<span className="flex items-center gap-1" style={{ paddingInlineStart: `${depth * 20}px` }}>
						<Button
							variant="ghost"
							size="icon-xs"
							aria-expanded={open}
							aria-label={open ? `Close ${entry.folder.name}` : `Open ${entry.folder.name}`}
							className="max-md:size-10"
							onClick={() => setOpen(!open)}
						>
							<CaretRightIcon
								className={cn(
									"transition-transform duration-(--duration-fast) ease-out motion-reduce:transition-none",
									open && "rotate-90",
								)}
							/>
						</Button>
						<FolderIcon aria-hidden className="size-4 text-muted-foreground" />
					</span>
				}
			>
				<div className="flex flex-col items-end gap-0.5 text-right tabular-nums">
					<span className="text-regular font-medium text-foreground">{formatBytes(entry.bytes)}</span>
					<span className="text-mini text-muted-foreground">{formatMonthly(entry.monthlyCost)}</span>
				</div>
			</CardRow>
			{open ? (
				below.isPending ? (
					<RowsSkeleton rows={1} />
				) : below.isError ? (
					<CardRow hint="Couldn’t load the folders below this one." />
				) : children.length === 0 ? (
					<CardRow
						leading={<span style={{ paddingInlineStart: `${(depth + 1) * 20 + 28}px` }} />}
						hint="No folders below this one; its files count above."
					/>
				) : (
					children.map((child) => (
						<FolderRow key={child.folder.id} teamSlug={teamSlug} entry={child} depth={depth + 1} />
					))
				)
			) : null}
		</>
	);
}

function LargestFiles({ teamSlug }: { teamSlug: string }) {
	const files = useStoredFiles();
	const [showAll, setShowAll] = useState(false);
	const list = files.data ?? [];
	if (files.isError) {
		return (
			<Section title="Largest files">
				<PageError error={files.error} retrying={files.isFetching} onRetry={() => void files.refetch()} />
			</Section>
		);
	}
	if (files.data && list.length === 0) return null;
	const shown = showAll ? list : list.slice(0, LARGEST);
	return (
		<Section
			title="Largest files"
			description="Move a file between classes, or re-hash it to check the stored bytes. Moves back to Standard are per file."
		>
			<CardList divided>
				{files.isPending ? (
					<RowsSkeleton rows={5} />
				) : (
					shown.map((entry) => (
						<FileRow key={`${entry.video.id}:${entry.role}`} teamSlug={teamSlug} entry={entry} />
					))
				)}
				{list.length > LARGEST ? (
					<CardListFooter
						meta={showAll ? `All ${list.length} files` : `${LARGEST} of ${list.length} files`}
						action={
							<Button variant="ghost" size="sm" onClick={() => setShowAll(!showAll)}>
								{showAll ? "Show fewer" : "Show all"}
							</Button>
						}
					/>
				) : null}
			</CardList>
		</Section>
	);
}

function FileRow({ teamSlug, entry }: { teamSlug: string; entry: StoredFile }) {
	const [jobId, setJobId] = useState<string | null>(null);
	const job = useStorageJob(jobId).data;
	const move = useMoveFile();
	const verify = useVerifyFile();
	const storageClass: StorageClass = entry.file.storageClass ?? "Standard";
	const running = move.isPending || verify.isPending || job?.status === "queued" || job?.status === "running";
	const label = entry.role === "source" ? "Original" : "Review copy";
	const name = entry.video.kind === "raw" ? (entry.file.filename ?? entry.video.title) : entry.video.title;

	const moveTo = (target: StorageClass) =>
		move.mutate(
			{ videoId: entry.video.id, role: entry.role, storageClass: target },
			{
				onSuccess: ({ job: started }) => {
					if (started) setJobId(started.id);
					else toast.success(`Moved to ${CLASS_LABELS[target]}`);
				},
				onError: (error) => toastApiError("Couldn’t move the file", error),
			},
		);
	const check = () =>
		verify.mutate(
			{ videoId: entry.video.id, role: entry.role },
			{
				onSuccess: ({ job: started }) => setJobId(started.id),
				onError: (error) => toastApiError("Couldn’t start the check", error),
			},
		);

	const items: MenuItem[] = [
		storageClass === "Standard"
			? {
					label: "Move to Infrequent Access",
					icon: <ArrowDownIcon />,
					disabled: running,
					onSelect: () => moveTo("InfrequentAccess"),
				}
			: {
					label: "Move to Standard",
					icon: <ArrowUpIcon />,
					disabled: running,
					onSelect: () => moveTo("Standard"),
				},
		{ label: "Verify stored bytes", icon: <ShieldCheckIcon />, disabled: running, onSelect: check },
	];

	return (
		<CardRow
			label={
				<Link
					to={videoPath(teamSlug, entry.video.id)}
					className="rounded-xs text-foreground outline-none hover:underline focus-visible:outline-2 focus-visible:outline-focus-ring"
				>
					{name}
				</Link>
			}
			hint={[entry.video.folder?.name, label, CLASS_LABELS[storageClass], verificationLabel(entry)]
				.filter(Boolean)
				.join(" · ")}
			status={jobStatus(job, running && !job)}
		>
			<div className="flex items-center gap-2">
				<span className="text-regular font-medium text-foreground tabular-nums">
					{formatBytes(entry.sizeBytes)}
				</span>
				<DropdownMenu>
					<DropdownMenuTrigger
						render={
							<Button
								variant="ghost"
								size="icon-sm"
								aria-label={`More for ${name} (${label.toLowerCase()})`}
								className="max-md:size-10"
							/>
						}
					>
						<DotsThreeIcon />
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end" className="min-w-56">
						<MenuItems items={items} />
					</DropdownMenuContent>
				</DropdownMenu>
			</div>
		</CardRow>
	);
}

function verificationLabel(entry: StoredFile) {
	if (entry.file.verification === "mismatch") return "Hash mismatch";
	if (entry.file.verification === "match") return "Verified";
	return null;
}

type Job = ReturnType<typeof useStorageJob>["data"];

/* The job's line under the row while it runs, and its outcome after. */
function jobStatus(job: Job, starting: boolean) {
	if (starting) return <SettingStatus tone="note">Starting…</SettingStatus>;
	if (!job) return undefined;
	const what =
		job.kind === "verify" ? "Checking" : `Moving to ${CLASS_LABELS[job.targetClass ?? "Standard"]}`;
	if (job.status === "queued") return <SettingStatus tone="note">{what}, queued</SettingStatus>;
	if (job.status === "running") {
		const percent = job.progress === null ? null : Math.round(job.progress * 100);
		return (
			<SettingStatus tone="note">{percent === null ? `${what}…` : `${what}, ${percent}%`}</SettingStatus>
		);
	}
	if (job.status === "failed") {
		return <SettingStatus tone="warning">{job.error ?? "The job failed."}</SettingStatus>;
	}
	if (job.kind === "verify") {
		return job.result?.match === false ? (
			<SettingStatus tone="warning">The stored bytes don’t match the recorded hash.</SettingStatus>
		) : (
			<SettingStatus tone="note">
				{job.result?.match ? "Checked: the stored bytes match." : "Checked: hash recorded."}
			</SettingStatus>
		);
	}
	return <SettingStatus tone="note">Moved to {CLASS_LABELS[job.targetClass ?? "Standard"]}.</SettingStatus>;
}

function RowsSkeleton({ rows }: { rows: number }) {
	return (
		<>
			{Array.from({ length: rows }, (_, index) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: static placeholders
				<div key={index} aria-hidden className="flex h-16 items-center gap-3 px-4">
					<Skeleton className="size-4 rounded-sm" />
					<div className="flex min-w-0 flex-1 flex-col gap-2">
						<Skeleton className="h-3.5 w-1/3 rounded-sm" />
						<Skeleton className="h-3 w-1/4 rounded-sm" />
					</div>
					<Skeleton className="h-3.5 w-16 rounded-sm" />
				</div>
			))}
		</>
	);
}
