import { useState } from "react";
import { BellIcon, WarningCircleIcon } from "#/components/icons/icons.tsx";
import { InboxRow } from "#/components/molecules/inbox/inbox-row.tsx";
import { LocalStatusGlyph } from "#/components/molecules/local/local-status.tsx";
import { type Hit, HitChip } from "#/components/molecules/search/hit-chip.tsx";
import { HitStrip } from "#/components/molecules/search/hit-strip.tsx";
import { SearchField } from "#/components/molecules/search/search-field.tsx";
import { SearchResultRow } from "#/components/molecules/search/search-result-row.tsx";
import { RangeList, RangeRow, type RangeRowData } from "#/components/molecules/selects/stringout.tsx";
import { ShotGrid, ShotTile, type ShotTileData } from "#/components/molecules/shots/shot-grid.tsx";
import { StorageSummary, StorageSummarySkeleton } from "#/components/molecules/storage/storage-summary.tsx";
import { DropdownMenuItem } from "#/components/ui/dropdown-menu.tsx";
import { Row, Specimen } from "./specimen.tsx";

/* Stream E: feature molecules (search, inbox, storage, collections, local folders). */
export function SpecimensE() {
	return (
		<>
			<SpecimensE1 />
			<SpecimensE2 />
		</>
	);
}

/* E1: search, the inbox and storage. Fixture data, made-up ids: links go
   nowhere real and stills are the empty frame. */
const NOW = Date.UTC(2026, 11, 10, 12);
const HOUR = 3_600_000;
const HREF = "#kitchen";

const HITS: Hit[] = [
	{ id: "h1", kind: "picture", t: 12.4, end: 15.2, snippet: "red car pulls up at the curb", href: HREF },
	{ id: "h2", kind: "speech", t: 48.1, end: 51, snippet: "and the car never came back", href: HREF },
	{
		id: "h3",
		kind: "comment",
		t: 63,
		end: null,
		snippet: "Can we hold on the car a beat longer?",
		href: HREF,
	},
	{ id: "h4", kind: "tag", t: 91.5, end: 96, snippet: "car", href: HREF },
	{ id: "h5", kind: "person", t: 110, end: 118, snippet: "driver", href: HREF },
];

function Still() {
	return <div className="size-full bg-muted" />;
}

function SpecimensE1() {
	const [query, setQuery] = useState("car");
	const [read, setRead] = useState(false);
	return (
		<>
			<Specimen
				title="Search field"
				description="The search page’s field: / focuses it, Esc clears then leaves, ↓ steps into the results."
			>
				<Row label="Filled">
					<SearchField value={query} onChange={setQuery} className="w-80" />
				</Row>
				<Row label="Empty">
					<SearchField value="" onChange={() => {}} className="w-80" />
				</Row>
			</Specimen>
			<Specimen
				title="Hit chip and hit strip"
				description="A timed hit that opens its moment, coloured by kind on the strip above the chips."
			>
				<Row label="Kinds">
					{HITS.map((hit) => (
						<HitChip key={hit.id} hit={hit} query="car" />
					))}
				</Row>
				<Row label="Strip, 2 min clip">
					<HitStrip duration={120} hits={HITS} className="w-96" />
				</Row>
			</Specimen>
			<Specimen
				title="Search result row"
				description="One video with every hit inside it: still with the best hit’s time, title and path, strip, chips."
			>
				<ul className="flex max-w-3xl flex-col gap-2">
					<SearchResultRow
						title="Launch film v3"
						path="Launch / Edits"
						href={HREF}
						thumbnail={<Still />}
						duration={120}
						hits={HITS}
						query="car"
					/>
					<SearchResultRow
						title="A001_C004_car_interior"
						path="Launch / Raw / Day 2"
						href={HREF}
						thumbnail={<Still />}
						duration={45}
						hits={HITS.slice(0, 1)}
						query="car"
					/>
					<SearchResultRow
						title="Car wash teaser"
						path={null}
						href={HREF}
						thumbnail={<Still />}
						duration={null}
						hits={[]}
						query="car"
					/>
				</ul>
			</Specimen>
			<Specimen
				title="Inbox row"
				description="64px: unread dot slot, avatar or system glyph, title and body, age; hover shows the read key (U)."
			>
				<ul className="flex max-w-2xl flex-col">
					<InboxRow
						id="n1"
						actor={{ name: "Ana Lima", avatarUrl: null }}
						title="Ana Lima mentioned you on Launch film v3"
						body="@sam can we hold on the car a beat longer?"
						createdAt={NOW - HOUR}
						unread={!read}
						href={HREF}
						onToggleRead={() => setRead(!read)}
					/>
					<InboxRow
						id="n2"
						actor={{ name: "Sam Ortiz", avatarUrl: null }}
						title="Sam Ortiz replied on Launch film v3"
						body="Done, it’s in v4."
						createdAt={NOW - 26 * HOUR}
						unread={false}
						href={HREF}
						selected
					/>
					<InboxRow
						id="n3"
						actor={null}
						glyph={<WarningCircleIcon />}
						title="QC failed on A001_C004_car_interior"
						body="Audio peaks above −1 dBFS at 00:00:12:04."
						createdAt={NOW - 3 * 24 * HOUR}
						unread
						href={HREF}
					/>
					<InboxRow
						id="n4"
						actor={null}
						glyph={<BellIcon />}
						title="Launch film v4 is ready to watch"
						body="A new version of a cut you commented on."
						createdAt={NOW - 9 * 24 * HOUR}
						unread={false}
						href={HREF}
					/>
				</ul>
			</Specimen>
			<Specimen
				title="Storage summary"
				description="The total and the monthly cost on one baseline, the meter by class, one muted note."
			>
				<div className="flex max-w-2xl flex-col gap-8">
					<StorageSummary
						totalBytes={4.2e12}
						standardBytes={1.5e12}
						infrequentAccessBytes={2.7e12}
						monthlyCost={61.4}
						note="Review copies 312 GB · 2 moves running"
					/>
					<StorageSummary
						totalBytes={8.4e9}
						standardBytes={8.4e9}
						infrequentAccessBytes={0}
						monthlyCost={0.13}
					/>
					<StorageSummarySkeleton />
				</div>
			</Specimen>
		</>
	);
}

/* E2: selects and stringouts, the shot index and Kinema Desktop's local
   status. Fixture data, made-up ids: stills are the empty frame (src null),
   links go nowhere real. */
const RANGES: RangeRowData[] = [
	{
		id: "r1",
		videoId: "v1",
		start: 12.5,
		durationSeconds: 3.5,
		startTimecode: "00:00:12:12",
		endTimecode: "00:00:16:00",
		name: "Establishing tilt",
		note: "Opens on the light",
		tags: ["wide", "broll"],
		color: "blue",
	},
	{
		id: "r2",
		videoId: "v2",
		start: 2,
		durationSeconds: 6.5,
		startTimecode: "00:00:02:00",
		endTimecode: "00:00:08:12",
		name: "Wide over the river",
		note: null,
		tags: [],
		color: "green",
	},
	{
		id: "r3",
		videoId: "v3",
		start: 21,
		durationSeconds: 12.2,
		startTimecode: "00:00:21:00",
		endTimecode: "00:00:33:05",
		name: "Walk and talk",
		note: null,
		tags: ["dialogue"],
		color: null,
	},
];

const SHOTS: ShotTileData[] = [
	{
		id: "s1",
		start: 0,
		end: 4,
		thumbnailUrl: null,
		tags: ["wide"],
		people: ["Ryan"],
		autoTags: ["outdoor", "sky"],
	},
	{ id: "s2", start: 4, end: 9, thumbnailUrl: null, tags: [], people: [], autoTags: ["street"] },
	{
		id: "s3",
		start: 9,
		end: 15,
		thumbnailUrl: null,
		tags: ["hero shot"],
		people: ["Ryan", "Ana"],
		autoTags: [],
	},
];

function SpecimensE2() {
	const [selected, setSelected] = useState<string[]>(["r2"]);
	const menu = <DropdownMenuItem>Open at the in point</DropdownMenuItem>;
	return (
		<>
			<Specimen
				title="Range row"
				description="One select or stringout place: still at the in point, name over tags and note, the range, its length. Hover shows the check and ⋯."
			>
				<Row label="Selects list (one selected)">
					<div className="w-full max-w-200">
						<RangeList label="Selects" onToggle={() => {}} onExtend={() => {}}>
							{RANGES.map((range) => (
								<RangeRow
									key={range.id}
									range={range}
									clipTitle="fixture-1080p"
									href={HREF}
									thumbSrc={null}
									selectable
									selected={selected.includes(range.id)}
									selecting={selected.length > 0}
									onSelect={(id) =>
										setSelected((now) =>
											now.includes(id) ? now.filter((entry) => entry !== id) : [...now, id],
										)
									}
									menu={menu}
								/>
							))}
						</RangeList>
					</div>
				</Row>
				<Row label="Stringout places (second playing)">
					<div className="w-full max-w-200">
						<RangeList label="Ranges in order" onToggle={() => {}} onExtend={() => {}}>
							{RANGES.map((range, index) => (
								<RangeRow
									key={range.id}
									range={range}
									clipTitle={null}
									href={HREF}
									thumbSrc={null}
									place={index + 1}
									playing={index === 1}
									menu={menu}
								/>
							))}
						</RangeList>
					</div>
				</Row>
			</Specimen>
			<Specimen
				title="Shot tile"
				description="One detected shot on the contact sheet: in timecode and length, people and tags (× removes), suggestions muted below."
			>
				<div className="w-full max-w-200">
					<ShotGrid label="Shots" density="m">
						{SHOTS.map((shot, index) => (
							<ShotTile
								key={shot.id}
								shot={shot}
								timecode={`00:00:${String(shot.start).padStart(2, "0")}:00`}
								href={HREF}
								current={index === 1}
								menu={menu}
								onRemovePerson={() => {}}
								onRemoveTag={() => {}}
							/>
						))}
					</ShotGrid>
				</div>
			</Specimen>
			<Specimen
				title="Local status"
				description="Where a file on this Mac stands against the cloud. The glyph draws nothing for local only."
			>
				<Row label="Glyph">
					<LocalStatusGlyph state={{ kind: "local" }} />
					<LocalStatusGlyph state={{ kind: "uploading", progress: null }} />
					<LocalStatusGlyph state={{ kind: "uploading", progress: 0.42 }} />
					<LocalStatusGlyph state={{ kind: "synced" }} />
					<LocalStatusGlyph state={{ kind: "failed" }} />
				</Row>
				<Row label="Chip">
					<span className="relative flex flex-wrap gap-2">
						<LocalStatusGlyph look="chip" state={{ kind: "local" }} />
						<LocalStatusGlyph look="chip" state={{ kind: "uploading", progress: 0.42 }} />
						<LocalStatusGlyph look="chip" state={{ kind: "synced" }} />
						<LocalStatusGlyph look="chip" state={{ kind: "failed" }} />
					</span>
				</Row>
			</Specimen>
		</>
	);
}
