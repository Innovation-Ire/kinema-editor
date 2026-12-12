import { useState } from "react";
import { QcBadge, QcCheckRow } from "#/components/molecules/qc/qc.tsx";
import { ReactionBar, ReactionPicker } from "#/components/molecules/review/reactions.tsx";
import { SeenBy } from "#/components/molecules/review/seen-by.tsx";
import type { ReactionSummary, VideoView } from "#shared/operations/social.ts";
import type { QcCheckResult } from "#shared/qc.ts";
import { Row, Specimen } from "./specimen.tsx";
import { AUTHOR, AUTHOR_B, FPS } from "./specimens-player.tsx";

/* B3: the video page's feature molecules (feature-surfaces.md): reactions,
   seen-by and quality checks. */

const REACTIONS: ReactionSummary[] = [
	{ emoji: "👍", count: 3, mine: true, users: [AUTHOR, AUTHOR_B] },
	{ emoji: "🎉", count: 1, mine: false, users: [AUTHOR] },
];

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 10, 12);
const view = (user: typeof AUTHOR, percent: number | null, ago: number | null): VideoView => ({
	videoId: "v",
	user,
	watchedSeconds: (percent ?? 0) * 90,
	percentWatched: percent,
	watchedRanges: [],
	lastPositionSeconds: ago === null ? null : 40,
	completed: percent !== null && percent >= 0.95,
	firstSeenAt: ago === null ? null : NOW - ago - DAY,
	lastSeenAt: ago === null ? null : NOW - ago,
});
const VIEWS: VideoView[] = [
	view(AUTHOR, 1, 2 * 3_600_000),
	view(AUTHOR_B, 0.42, DAY),
	view({ ...AUTHOR, id: "u3", name: "Carl Ito" }, null, null),
];

const CHECKS: QcCheckResult[] = [
	{
		id: "loudness",
		label: "Loudness",
		status: "fail",
		summary: "-9.6 LUFS integrated (target -14.0, +4.4 LU), true peak 0.3 dBTP (over -1.0).",
		heuristic: false,
		measured: {},
		expected: {},
		events: [],
		eventCount: 0,
	},
	{
		id: "black",
		label: "Black frames",
		status: "warn",
		summary: "2 black runs in the programme, longest 0.04 s.",
		heuristic: false,
		measured: {},
		expected: {},
		events: [
			{
				startSeconds: 41.208,
				endSeconds: 41.25,
				durationSeconds: 0.042,
				status: "warn",
				note: "Single black frame.",
			},
			{
				startSeconds: 62,
				endSeconds: 62.04,
				durationSeconds: 0.04,
				status: "warn",
				note: "Single black frame.",
			},
		],
		eventCount: 2,
	},
	{
		id: "colour",
		label: "Colour tags",
		status: "pass",
		summary: "Tagged bt709/bt709/bt709, tv range.",
		heuristic: false,
		measured: {},
		expected: {},
		events: [],
		eventCount: 0,
	},
];

export function FeatureSpecimens() {
	const [reactions, setReactions] = useState(REACTIONS);
	const toggle = (emoji: string, add: boolean) =>
		setReactions((current) => {
			const found = current.find((entry) => entry.emoji === emoji);
			if (add && !found) return [...current, { emoji, count: 1, mine: true, users: [AUTHOR_B] }];
			return current
				.map((entry) =>
					entry.emoji === emoji ? { ...entry, mine: add, count: entry.count + (add ? 1 : -1) } : entry,
				)
				.filter((entry) => entry.count > 0);
		});
	return (
		<Specimen title="Video features" description="Reactions on a comment, seen-by and quality checks.">
			<Row label="ReactionBar (yours on the selected wash), ReactionPicker">
				<ReactionBar reactions={reactions} onToggle={toggle} />
				<ReactionPicker
					mine={new Set(reactions.filter((entry) => entry.mine).map((entry) => entry.emoji))}
					onToggle={toggle}
				/>
			</Row>
			<Row label="SeenBy: watched it all, part way, not yet">
				<div className="w-90">
					<SeenBy views={VIEWS} status="success" />
				</div>
			</Row>
			<Row label="QcBadge: passed, warnings, failed, checking">
				<QcBadge state={{ summary: "pass", warnings: 0 }} />
				<QcBadge state={{ summary: "warn", warnings: 2 }} />
				<QcBadge state={{ summary: "fail", warnings: 1 }} />
				<QcBadge state="checking" />
			</Row>
			<Row label="QcCheckRow: failed, a warning with findings that seek, passed">
				<ul className="flex w-90 flex-col">
					{CHECKS.map((check) => (
						<QcCheckRow key={check.id} check={check} frameRate={FPS} withHours={false} onSeek={() => {}} />
					))}
				</ul>
			</Row>
		</Specimen>
	);
}
