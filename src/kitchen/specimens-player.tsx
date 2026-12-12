import { type ReactNode, useMemo, useState } from "react";
import { type CompareMode, CompareStage } from "#/components/molecules/player/compare-stage.tsx";
import { PlayerControlBar } from "#/components/molecules/player/player-control-bar.tsx";
import {
	createPlayerStore,
	type PlayerCommands,
	type PlayerSnapshot,
	type PlayerStore,
	type TimeSpan,
} from "#/components/molecules/player/player-store.ts";
import { RangePopover } from "#/components/molecules/player/range-popover.tsx";
import { TimecodeButton } from "#/components/molecules/player/timecode-button.tsx";
import { type TimelineMarker, TimelineScrubber } from "#/components/molecules/player/timeline-scrubber.tsx";
import { VersionSwitcher } from "#/components/molecules/player/version-switcher.tsx";
import { Button } from "#/components/ui/button.tsx";
import { cn } from "#/lib/utils.ts";
import type { VersionGroup, Video } from "#shared/contract.ts";
import { Row, Specimen } from "./specimen.tsx";
import { SampleFrame } from "./specimens-annotations.tsx";

/* Stream B, the player: every state the video and compare pages show,
   without a stream. The player molecules run on a store the kitchen drives
   itself (useFakePlayer), which the review and video-feature specimens use
   too, with the same frame rate and authors. */

export const FPS = 23.976;

/** A store and commands the kitchen drives itself: no stream, no element. */
export function useFakePlayer(initial: Partial<PlayerSnapshot>) {
	const [store] = useState<PlayerStore>(() =>
		createPlayerStore({ duration: 60, ready: true, started: true, ...initial }),
	);
	const commands = useMemo<PlayerCommands>(() => {
		const seek = (seconds: number) =>
			store.set({ currentTime: Math.min(store.get().duration, Math.max(0, seconds)) });
		return {
			play: () => store.set({ paused: false }),
			pause: () => store.set({ paused: true }),
			toggle: () => store.set({ paused: !store.get().paused }),
			seek,
			seekBy: (delta) => seek(store.get().currentTime + delta),
			step: (delta) => seek(store.get().currentTime + delta / FPS),
			setVolume: (volume) => store.set({ volume, muted: false }),
			toggleMute: () => store.set({ muted: !store.get().muted }),
			setRate: (rate) => store.set({ rate }),
			nudgeRate: () => {},
			toggleCaptions: () => store.set({ captions: store.get().captions === "on" ? "off" : "on" }),
			pictureInPicture: () => {},
		};
	}, [store]);
	return { store, commands };
}

export const AUTHOR = { id: "u1", name: "Ana Ruiz", email: "ana@example.com", avatarUrl: null, via: null };
export const AUTHOR_B = {
	id: "u2",
	name: "Sam Rivera",
	email: "sam@example.com",
	avatarUrl: null,
	via: null,
};

const SAMPLE_MARKERS: TimelineMarker[] = [
	{
		id: "m1",
		time: 4.2,
		tone: "open",
		annotated: false,
		author: AUTHOR,
		text: "Hold on the title a beat longer",
	},
	{
		id: "m2",
		time: 12.4,
		tone: "open",
		annotated: true,
		author: AUTHOR_B,
		text: "Pull the grade warmer here",
	},
	{ id: "m3", time: 12.8, tone: "resolved", annotated: false, author: AUTHOR, text: "Fixed in v3" },
	{ id: "m4", time: 13.1, tone: "open", annotated: false, author: AUTHOR, text: "Jump cut" },
	{
		id: "m5",
		time: 30,
		range: [30, 38],
		tone: "open",
		annotated: false,
		author: AUTHOR_B,
		text: "Trim the pause before the line",
	},
	{ id: "m6", time: 51, tone: "resolved", annotated: false, author: AUTHOR, text: "Music in earlier" },
];

function Island({ children, className }: { children: ReactNode; className?: string }) {
	return (
		<div className={cn("dark w-full max-w-4xl rounded-lg bg-black text-foreground", className)}>
			{children}
		</div>
	);
}

function PlayerRow({
	label,
	initial,
	ready = true,
	compact = false,
	selection = null,
	endedFrom = null,
	withMarkers = true,
}: {
	label: string;
	initial: Partial<PlayerSnapshot>;
	ready?: boolean;
	compact?: boolean;
	selection?: TimeSpan | null;
	endedFrom?: number | null;
	withMarkers?: boolean;
}) {
	const { store, commands } = useFakePlayer(initial);
	const [range, setRange] = useState<TimeSpan | null>(selection);
	const [selected, setSelected] = useState<string | null>(null);
	const [loop, setLoop] = useState(false);
	return (
		<Row label={label}>
			<Island className={compact ? "max-w-sm" : undefined}>
				<div className="h-6" />
				<TimelineScrubber
					store={store}
					frameRate={FPS}
					withHours={false}
					disabled={!ready}
					markers={withMarkers ? SAMPLE_MARKERS : []}
					selectedMarkerId={selected}
					selection={range}
					endedFrom={endedFrom}
					selectionPopover={
						range && range[1] > range[0] ? (
							<RangePopover
								onComment={() => {}}
								onClear={() => setRange(null)}
								loop={loop}
								onLoopChange={setLoop}
							/>
						) : undefined
					}
					onSeek={commands.seek}
					onSelect={setRange}
					onMarker={setSelected}
				/>
				<PlayerControlBar
					store={store}
					commands={commands}
					frameRate={FPS}
					withHours={false}
					ready={ready}
					fullscreen={false}
					onToggleFullscreen={() => {}}
					compact={compact}
					quality={
						ready
							? { value: "1080p", allow4k: false, switching: false, onChange: () => {}, onEncode4k: () => {} }
							: null
					}
				/>
			</Island>
		</Row>
	);
}

function fakeVideo(partial: Partial<Video> & { id: string; versionNumber: number }): Video {
	return {
		kind: "cut",
		variant: null,
		picked: false,
		isHead: false,
		status: "ready",
		uploadedBy: AUTHOR,
		createdAt: Date.now() - 86_400_000,
		...partial,
	} as Video;
}

const VERSIONS: VersionGroup[] = [
	{ versionNumber: 1, variants: [fakeVideo({ id: "v1", versionNumber: 1 })] },
	{
		versionNumber: 2,
		variants: [fakeVideo({ id: "v2", versionNumber: 2, createdAt: Date.now() - 7_200_000 })],
	},
	{
		versionNumber: 3,
		variants: [
			fakeVideo({ id: "v3a", versionNumber: 3, variant: "Grade A", isHead: true, picked: true }),
			fakeVideo({ id: "v3b", versionNumber: 3, variant: "Grade B", status: "processing" }),
		],
	},
] as VersionGroup[];

function SwitcherDemo() {
	const all = VERSIONS.flatMap((group) => group.variants);
	const [current, setCurrent] = useState("v3a");
	const video = all.find((entry) => entry.id === current) ?? all[0];
	if (!video) return null;
	return (
		<VersionSwitcher
			video={video}
			versions={VERSIONS}
			onSwitch={setCurrent}
			actions={{
				onUploadVersion: () => {},
				onAddVariant: () => {},
				onPick: () => {},
				onRename: () => {},
				onCompare: () => {},
			}}
		/>
	);
}

function CompareDemo() {
	const [mode, setMode] = useState<CompareMode>("wipe");
	const [wipe, setWipe] = useState(50);
	const [showing, setShowing] = useState<"A" | "B">("B");
	return (
		<div className="flex w-full max-w-3xl flex-col gap-2">
			<div className="flex gap-1">
				{(["side", "wipe", "toggle"] as const).map((value) => (
					<Button
						key={value}
						size="xs"
						variant={mode === value ? "secondary" : "ghost"}
						onClick={() => setMode(value)}
					>
						{value}
					</Button>
				))}
				{mode === "toggle" ? (
					<Button size="xs" variant="ghost" onClick={() => setShowing(showing === "A" ? "B" : "A")}>
						Flip (T)
					</Button>
				) : null}
			</div>
			<div className="dark aspect-video w-full overflow-clip rounded-lg">
				<CompareStage
					mode={mode}
					labelA="A · v2"
					labelB="B · v3"
					wipe={wipe}
					onWipe={setWipe}
					showing={showing}
					a={<SampleFrame className="rounded-none grayscale" />}
					b={<SampleFrame className="rounded-none" />}
				/>
			</div>
		</div>
	);
}

export function PlayerSpecimens() {
	return (
		<Specimen
			title="Player"
			description="One timeline, one control bar, one clock. Arrows, Home and End work on the focused timeline; ⇧-drag selects a range."
		>
			<PlayerRow
				label="Paused at 00:12:10, markers (a cluster, a range, resolved, a drawing)"
				initial={{ currentTime: 12.4, buffered: [[0, 24]] }}
			/>
			<PlayerRow
				label="An in/out selection with its popover"
				initial={{ currentTime: 30, buffered: [[0, 40]] }}
				selection={[30, 38]}
			/>
			<PlayerRow
				label="Not ready: the clock and full screen only"
				initial={{ ready: false }}
				ready={false}
				withMarkers={false}
			/>
			<PlayerRow
				label="Compare: one side ends at 00:45 (hatched)"
				initial={{ currentTime: 20 }}
				endedFrom={45}
				withMarkers={false}
			/>
			<PlayerRow label="Phone: 40px keys, speed and quality in ⚙" initial={{ currentTime: 8 }} compact />
			<Row label="TimecodeButton (click cycles timecode, frames, seconds)">
				<Island className="w-fit p-1">
					<TimecodeFixture />
				</Island>
			</Row>
			<Row label="VersionSwitcher (versions newest first, looks indented, footer actions)">
				<SwitcherDemo />
				<VersionSwitcher
					video={fakeVideo({ id: "raw", versionNumber: 1, kind: "raw" })}
					versions={[]}
					onSwitch={() => {}}
				/>
			</Row>
			<Row label="CompareStage: side by side, wipe (drag or ←/→ on the knob), toggle">
				<CompareDemo />
			</Row>
		</Specimen>
	);
}

function TimecodeFixture() {
	const { store } = useFakePlayer({ currentTime: 72.46 });
	return <TimecodeButton store={store} frameRate={FPS} withHours={false} />;
}
