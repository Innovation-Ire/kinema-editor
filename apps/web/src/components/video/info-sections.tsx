import { Link } from "@tanstack/react-router";
import { type ReactNode, useLayoutEffect, useRef } from "react";
import { ArrowClockwiseIcon } from "#/components/icons/icons.tsx";
import { type PlayerStore, usePlayerSelector } from "#/components/molecules/player/player-store.ts";
import { QcBadge, type QcBadgeState, QcCheckRow } from "#/components/molecules/qc/qc.tsx";
import { SeenBy } from "#/components/molecules/review/seen-by.tsx";
import { ShotGrid, ShotTile } from "#/components/molecules/shots/shot-grid.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import { toastApiError } from "#/lib/api-errors.ts";
import { isQcRunning, useRunQc, type VideoQc } from "#/lib/queries/qc.ts";
import { useVideoViews } from "#/lib/queries/social.ts";
import type { Shot } from "#shared/operations/media-index.ts";
import { formatTimecode } from "#shared/timecode.ts";
import { InfoSection } from "./info-panel.tsx";

/* The Info tab's B3 sections: who has seen this version, its quality checks,
   and a strip of its shots. Each owns its query, so they load only while
   Info is open. */

export function SeenBySection({ videoId }: { videoId: string }) {
	const views = useVideoViews(videoId);
	return <SeenBy views={views.data} status={views.status} />;
}

/** The header badge's state: the report's verdict, or "checking" while the first run works. */
export function qcBadgeState(qc: VideoQc | undefined): QcBadgeState | null {
	if (qc?.report) {
		return { summary: qc.report.summary, warnings: qc.report.counts.warn };
	}
	return isQcRunning(qc) ? "checking" : null;
}

export function QcSection({
	videoId,
	qc,
	status,
	canRun,
	frameRate,
	withHours,
	onSeekRange,
}: {
	videoId: string;
	qc: VideoQc | undefined;
	status: "pending" | "error" | "success";
	canRun: boolean;
	frameRate: number | null;
	withHours: boolean;
	onSeekRange: (start: number, end: number | null) => void;
}) {
	const run = useRunQc(videoId);
	const running = isQcRunning(qc) || run.isPending;
	const report = qc?.report ?? null;
	const badge = qcBadgeState(qc);

	const runKey = canRun ? (
		<KeyTooltip label={report ? "Run the checks again" : "Run the checks"}>
			<Button
				variant="ghost"
				size="xs"
				disabled={running}
				onClick={() =>
					run.mutate(undefined, { onError: (error) => toastApiError("Couldn’t start the checks", error) })
				}
			>
				<ArrowClockwiseIcon />
				{report ? "Run again" : "Run checks"}
			</Button>
		</KeyTooltip>
	) : null;

	let body: ReactNode;
	if (status === "pending") {
		body = (
			<div aria-hidden className="flex flex-col gap-2 py-1.5">
				<Skeleton className="h-3 w-1/3 rounded-xs" />
				<Skeleton className="h-3 w-2/3 rounded-xs" />
			</div>
		);
	} else if (status === "error") {
		body = <p className="text-small text-muted-foreground">Couldn’t load the checks.</p>;
	} else if (report) {
		body = (
			<ul aria-label="Checks" className="flex flex-col">
				{report.checks.map((check) => (
					<QcCheckRow
						key={check.id}
						check={check}
						frameRate={frameRate}
						withHours={withHours}
						onSeek={onSeekRange}
					/>
				))}
			</ul>
		);
	} else if (running) {
		body = null;
	} else if (qc?.run?.status === "failed") {
		body = (
			<div className="flex flex-col gap-0.5">
				<p className="text-small text-muted-foreground">The last run didn’t finish.</p>
				{qc.run.error ? <p className="text-mini break-words text-faint-foreground">{qc.run.error}</p> : null}
			</div>
		);
	} else {
		body = <p className="text-small text-muted-foreground">Not checked yet.</p>;
	}

	return (
		<InfoSection
			title="Quality checks"
			id="info-qc"
			accessory={
				<span className="flex items-center gap-toolbar">
					{badge ? <QcBadge state={running && !report ? "checking" : badge} /> : null}
					{running && report ? <QcBadge state="checking" /> : null}
					{runKey}
				</span>
			}
		>
			{body}
		</InfoSection>
	);
}

/** The shot under `seconds`, by index (shots are in order). */
function shotAt(shots: readonly Shot[], seconds: number) {
	let low = 0;
	let high = shots.length - 1;
	while (low <= high) {
		const mid = (low + high) >> 1;
		const shot = shots[mid];
		if (!shot) break;
		if (seconds < shot.start) high = mid - 1;
		else if (seconds >= shot.end) low = mid + 1;
		else return mid;
	}
	return -1;
}

export function ShotsStrip({
	shots,
	status,
	store,
	frameRate,
	withHours,
	videoHref,
	contactSheetHref,
}: {
	shots: readonly Shot[] | undefined;
	status: "pending" | "error" | "success";
	store: PlayerStore;
	frameRate: number | null;
	withHours: boolean;
	/** The video at a moment, with a shot's span selected. */
	videoHref: (start: number, end: number) => string;
	contactSheetHref: string;
}) {
	const current = usePlayerSelector(store, (state) => (shots ? shotAt(shots, state.currentTime) : -1));
	const scrollerRef = useRef<HTMLDivElement>(null);

	/* Keep the current shot in view inside the strip (never scrolls the panel). */
	useLayoutEffect(() => {
		const scroller = scrollerRef.current;
		if (!scroller || current < 0) return;
		const tile = scroller.querySelectorAll<HTMLElement>("[data-media-item]")[current];
		if (!tile) return;
		const left = tile.offsetLeft - scroller.offsetLeft;
		if (left < scroller.scrollLeft || left + tile.offsetWidth > scroller.scrollLeft + scroller.clientWidth)
			scroller.scrollLeft = left - 8;
	}, [current]);

	if (status === "error" || (status === "success" && (shots?.length ?? 0) === 0)) return null;

	return (
		<InfoSection
			title={shots ? `Shots · ${shots.length}` : "Shots"}
			accessory={
				<Button variant="ghost" size="xs" render={<Link to={contactSheetHref} />}>
					Contact sheet
				</Button>
			}
		>
			{shots ? (
				<div
					ref={scrollerRef}
					className="-mx-4 overflow-x-auto overscroll-x-contain px-4 py-2 [scrollbar-width:thin]"
				>
					<ShotGrid
						label="Shots"
						className="grid-flow-col auto-cols-[9rem] grid-cols-none gap-x-4 max-md:grid-cols-none max-md:gap-x-4 max-md:gap-y-0"
					>
						{shots.map((shot, index) => (
							<ShotTile
								key={shot.id}
								shot={{ ...shot, tags: shot.tags, people: shot.people, autoTags: [] }}
								timecode={formatTimecode(shot.start, frameRate, withHours)}
								href={videoHref(shot.start, shot.end)}
								current={index === current}
							/>
						))}
					</ShotGrid>
				</div>
			) : (
				<div aria-hidden className="flex gap-4 py-2">
					<Skeleton className="aspect-video w-36 rounded-lg" />
					<Skeleton className="aspect-video w-36 rounded-lg" />
				</div>
			)}
		</InfoSection>
	);
}
