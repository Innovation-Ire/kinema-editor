import { type ReactNode, useState } from "react";
import {
	CheckCircleIcon,
	InfoIcon,
	MinusCircleIcon,
	ShieldCheckIcon,
	WarningIcon,
	XCircleIcon,
} from "#/components/icons/icons.tsx";
import { StatusPill, type StatusTone } from "#/components/kit/status.tsx";
import { Button } from "#/components/ui/button.tsx";
import { PixelStatusGlyph } from "#/components/ui/pixel-status-glyph.tsx";
import { cn } from "#/lib/utils.ts";
import type { QcCheckResult, QcCheckStatus, QcSummary } from "#shared/qc.ts";
import { formatTimecode } from "#shared/timecode.ts";

/* Automatic quality checks.

   QcBadge: a StatusPill with the shield: "QC passed" (neutral), "2 QC
   warnings" (warn), "QC failed" (error); while a run is queued or running
   with no report yet, the working glyph and "Checking".

   QcCheckRow: one check. The name in text-regular, what was measured on
   the line under it, the verdict's glyph on the right. Findings with a
   time (black frames, holds, flashes) list as mono timecode chips that
   seek; past six, "+N more". */

export type QcBadgeState = { summary: QcSummary; warnings: number } | "checking";

const BADGE_TONE: Record<QcSummary, StatusTone> = { pass: "neutral", warn: "warn", fail: "error" };

export function qcBadgeLabel(state: QcBadgeState) {
	if (state === "checking") return "Checking";
	if (state.summary === "pass") return "QC passed";
	if (state.summary === "fail") return "QC failed";
	return state.warnings === 1 ? "1 QC warning" : `${state.warnings} QC warnings`;
}

export function QcBadge({ state, className }: { state: QcBadgeState; className?: string }) {
	if (state === "checking") {
		return (
			<span
				data-slot="qc-badge"
				className={cn("inline-flex h-5 items-center gap-1.5 text-micro text-muted-foreground", className)}
			>
				<PixelStatusGlyph status="working" size={12} />
				Checking
			</span>
		);
	}
	return (
		<StatusPill tone={BADGE_TONE[state.summary]} className={className}>
			<ShieldCheckIcon aria-hidden className="size-3" />
			{qcBadgeLabel(state)}
		</StatusPill>
	);
}

const STATUS_GLYPH: Record<QcCheckStatus, { icon: ReactNode; label: string }> = {
	pass: { icon: <CheckCircleIcon weight="fill" className="size-4 text-status-ready-ink" />, label: "Passed" },
	warn: { icon: <WarningIcon weight="fill" className="size-4 text-status-waiting-ink" />, label: "Warning" },
	fail: { icon: <XCircleIcon weight="fill" className="size-4 text-status-failed-ink" />, label: "Failed" },
	info: { icon: <InfoIcon className="size-4 text-muted-foreground" />, label: "Reported only" },
	skipped: { icon: <MinusCircleIcon className="size-4 text-faint-foreground" />, label: "Not measured" },
};

const EVENTS_SHOWN = 6;

export function QcCheckRow({
	check,
	frameRate,
	withHours,
	onSeek,
}: {
	check: QcCheckResult;
	frameRate: number | null;
	withHours: boolean;
	/** Seeks and selects the finding's span. */
	onSeek?: (start: number, end: number | null) => void;
}) {
	const [allEvents, setAllEvents] = useState(false);
	const glyph = STATUS_GLYPH[check.status];
	const events = allEvents ? check.events : check.events.slice(0, EVENTS_SHOWN);
	const more = check.eventCount - events.length;
	return (
		<li data-slot="qc-check" data-status={check.status} className="flex flex-col gap-1.5 py-1.5">
			<div className="flex min-w-0 items-start gap-3">
				<div className="flex min-w-0 flex-1 flex-col">
					<span className="text-regular text-foreground">
						{check.label}
						{check.heuristic ? <span className="text-muted-foreground"> · heuristic</span> : null}
					</span>
					<span className="text-mini text-muted-foreground">{check.summary}</span>
				</div>
				<span className="flex h-5 shrink-0 items-center" title={glyph.label}>
					<span aria-hidden>{glyph.icon}</span>
					<span className="sr-only">{glyph.label}</span>
				</span>
			</div>
			{events.length > 0 ? (
				<ul aria-label={`${check.label} findings`} className="flex flex-wrap gap-1">
					{events.map((event) => {
						const at = formatTimecode(event.startSeconds, frameRate, withHours);
						return (
							<li key={`${event.startSeconds}:${event.note}`}>
								<Button
									variant="text"
									size={null}
									disabled={!onSeek}
									title={event.note}
									aria-label={`Go to ${at}: ${event.note}`}
									className={cn(
										"h-5 rounded-xs bg-muted px-1 font-mono text-micro font-normal tabular-nums hover:bg-state-hover",
										event.status === "fail"
											? "text-status-failed-ink"
											: event.status === "warn"
												? "text-status-waiting-ink"
												: "text-foreground",
									)}
									onClick={() => onSeek?.(event.startSeconds, event.endSeconds)}
								>
									{at}
								</Button>
							</li>
						);
					})}
					{more > 0 && !allEvents && check.events.length > EVENTS_SHOWN ? (
						<li>
							<Button
								variant="text"
								size="inline"
								className="h-5 text-mini text-muted-foreground hover:text-foreground"
								onClick={() => setAllEvents(true)}
							>
								+{check.events.length - EVENTS_SHOWN} more
							</Button>
						</li>
					) : more > 0 ? (
						<li className="flex h-5 items-center text-mini text-muted-foreground">+{more} not listed</li>
					) : null}
				</ul>
			) : null}
		</li>
	);
}
