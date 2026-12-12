import type { ReactNode } from "react";
import {
	ArrowsExpandIcon,
	ArrowsReduceIcon,
	CaretDownIcon,
	CaretLeftIcon,
	CaretRightIcon,
	ClosedCaptionsIcon,
	GearIcon,
	PauseIcon,
	PlayIcon,
	SparkleIcon,
	SpeakerHighIcon,
	SpeakerSlashIcon,
} from "#/components/icons/icons.tsx";
import { Button } from "#/components/ui/button.tsx";
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "#/components/ui/dropdown-menu.tsx";
import { Slider } from "#/components/ui/slider.tsx";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import type { MaxResolution } from "#/lib/queries/playback.ts";
import { cn } from "#/lib/utils.ts";
import { PLAYBACK_RATES, type PlayerCommands, type PlayerStore, usePlayerSelector } from "./player-store.ts";
import { TimecodeButton } from "./timecode-button.tsx";

/* The player's one control bar: 44px on the dark island, 32px icon keys with 16px glyphs. Left:
   play, previous and next frame, the clock. Right: volume, speed,
   captions (only with text tracks), quality (only when ready), full
   screen. Not ready, only the clock (dashes) and full screen render; the
   rest are absent, not greyed. On phones speed, captions and quality fold
   into one ⚙ menu: one control per job, two containers by breakpoint.

   The same component is the full-screen overlay; the page moves it, it
   never draws a second one. Menus open inside `portalRoot` (the stage) so
   they still show in full screen. */

export type QualityControl = {
	value: MaxResolution;
	/* A 4K rendition exists. */
	allow4k: boolean;
	/* The new session is loading; the old one keeps playing. */
	switching: boolean;
	onChange: (value: MaxResolution) => void;
	/* Editors: re-encode at up to 4K (opens the cost dialog). */
	onEncode4k?: () => void;
	/* A 4K encode is running. */
	encodePending?: boolean;
};

const QUALITY_LABEL: Record<MaxResolution, string> = { "1080p": "Auto", "2160p": "4K" };

const rateLabel = (rate: number) => `${rate}×`;

/* Glyph keys: 32px, 16px glyphs. */
const ICON_KEY = "max-md:h-11 min-[22.5rem]:max-md:w-11 [&_svg:not([class*='size-'])]:size-4";

function VolumeControl({ store, commands }: { store: PlayerStore; commands: PlayerCommands }) {
	const muted = usePlayerSelector(store, (state) => state.muted);
	const volume = usePlayerSelector(store, (state) => state.volume);
	const silent = muted || volume === 0;
	return (
		<div className="group/volume flex items-center" data-slot="volume">
			<KeyTooltip label={silent ? "Unmute" : "Mute"} shortcut="M">
				<Button
					variant="ghost"
					size="icon-sm"
					aria-label={silent ? "Unmute" : "Mute"}
					className={ICON_KEY}
					onClick={commands.toggleMute}
				>
					{silent ? <SpeakerSlashIcon /> : <SpeakerHighIcon />}
				</Button>
			</KeyTooltip>
			{/* A reserved 64px slot: revealing the slider never moves a key. */}
			<div className="w-16 px-1 opacity-0 transition-opacity duration-(--duration-fast) ease-out group-focus-within/volume:opacity-100 group-hover/volume:opacity-100 [@media(hover:none)]:hidden">
				<Slider
					aria-label="Volume"
					min={0}
					max={1}
					step={0.05}
					value={silent ? 0 : volume}
					onValueChange={(next) => commands.setVolume(Array.isArray(next) ? (next[0] ?? 0) : next)}
				/>
			</div>
		</div>
	);
}

function SpeedMenu({
	store,
	commands,
	portalRoot,
}: {
	store: PlayerStore;
	commands: PlayerCommands;
	portalRoot?: HTMLElement | null;
}) {
	const rate = usePlayerSelector(store, (state) => state.rate);
	return (
		<DropdownMenu>
			<KeyTooltip label="Speed" shortcut="⇧< ⇧>">
				<DropdownMenuTrigger
					render={<Button variant="ghost" size="xs" aria-label={`Speed: ${rateLabel(rate)}`} />}
				>
					<span className="font-mono tabular-nums">{rateLabel(rate)}</span>
				</DropdownMenuTrigger>
			</KeyTooltip>
			<DropdownMenuContent side="top" align="end" portalRoot={portalRoot} className="min-w-32">
				<DropdownMenuRadioGroup value={String(rate)} onValueChange={(next) => commands.setRate(Number(next))}>
					<DropdownMenuLabel>Speed</DropdownMenuLabel>
					{PLAYBACK_RATES.map((option) => (
						<DropdownMenuRadioItem key={option} value={String(option)}>
							<span className="font-mono tabular-nums">{rateLabel(option)}</span>
						</DropdownMenuRadioItem>
					))}
				</DropdownMenuRadioGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

function QualityItems({ quality }: { quality: QualityControl }) {
	return (
		<>
			<DropdownMenuRadioGroup
				value={quality.value}
				onValueChange={(next) => quality.onChange(next as MaxResolution)}
			>
				<DropdownMenuLabel>Quality</DropdownMenuLabel>
				<DropdownMenuRadioItem value="1080p">Auto (up to 1080p)</DropdownMenuRadioItem>
				{quality.allow4k ? <DropdownMenuRadioItem value="2160p">4K</DropdownMenuRadioItem> : null}
			</DropdownMenuRadioGroup>
			{quality.encodePending ? (
				<>
					<DropdownMenuSeparator />
					<DropdownMenuItem disabled>
						<SparkleIcon />
						Encoding in 4K
					</DropdownMenuItem>
				</>
			) : quality.onEncode4k ? (
				<>
					<DropdownMenuSeparator />
					<DropdownMenuItem onClick={quality.onEncode4k}>
						<SparkleIcon />
						<span className="flex min-w-0 flex-col">
							<span>Encode in 4K…</span>
							<span className="text-mini text-muted-foreground">
								Re-encodes the original; costs more to store
							</span>
						</span>
					</DropdownMenuItem>
				</>
			) : null}
		</>
	);
}

function QualityMenu({ quality, portalRoot }: { quality: QualityControl; portalRoot?: HTMLElement | null }) {
	return (
		<DropdownMenu>
			<KeyTooltip label="Quality">
				<DropdownMenuTrigger
					render={
						<Button
							variant="ghost"
							size="xs"
							aria-label={`Quality: ${QUALITY_LABEL[quality.value]}`}
							aria-busy={quality.switching || undefined}
						/>
					}
				>
					<span>{QUALITY_LABEL[quality.value]}</span>
					<CaretDownIcon className="size-3 text-muted-foreground" />
				</DropdownMenuTrigger>
			</KeyTooltip>
			<DropdownMenuContent side="top" align="end" portalRoot={portalRoot} className="min-w-52">
				<QualityItems quality={quality} />
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/* Phones: speed, captions and quality in one menu. */
function SettingsMenu({
	store,
	commands,
	quality,
	portalRoot,
}: {
	store: PlayerStore;
	commands: PlayerCommands;
	quality: QualityControl | null;
	portalRoot?: HTMLElement | null;
}) {
	const rate = usePlayerSelector(store, (state) => state.rate);
	const captions = usePlayerSelector(store, (state) => state.captions);
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={<Button variant="ghost" size="icon" aria-label="Playback settings" className={ICON_KEY} />}
			>
				<GearIcon />
			</DropdownMenuTrigger>
			<DropdownMenuContent side="top" align="end" portalRoot={portalRoot} className="min-w-52">
				<DropdownMenuRadioGroup value={String(rate)} onValueChange={(next) => commands.setRate(Number(next))}>
					<DropdownMenuLabel>Speed</DropdownMenuLabel>
					{PLAYBACK_RATES.map((option) => (
						<DropdownMenuRadioItem key={option} value={String(option)}>
							<span className="font-mono tabular-nums">{rateLabel(option)}</span>
						</DropdownMenuRadioItem>
					))}
				</DropdownMenuRadioGroup>
				{captions !== "none" ? (
					<>
						<DropdownMenuSeparator />
						<DropdownMenuGroup>
							<DropdownMenuCheckboxItem checked={captions === "on"} onCheckedChange={commands.toggleCaptions}>
								Captions
							</DropdownMenuCheckboxItem>
						</DropdownMenuGroup>
					</>
				) : null}
				{quality ? (
					<>
						<DropdownMenuSeparator />
						<QualityItems quality={quality} />
					</>
				) : null}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

export function PlayerControlBar({
	store,
	commands,
	frameRate,
	withHours,
	ready,
	fullscreen,
	onToggleFullscreen,
	quality = null,
	extra,
	compact = false,
	portalRoot,
	duration,
	audioStore,
	className,
}: {
	store: PlayerStore;
	commands: PlayerCommands;
	frameRate: number | null;
	withHours: boolean;
	ready: boolean;
	fullscreen: boolean;
	onToggleFullscreen: () => void;
	/** Only when ready; null hides the quality key. */
	quality?: QualityControl | null;
	/** Extra keys before speed (compare's audio source). */
	extra?: ReactNode;
	/** Phones: 40px keys, speed/captions/quality folded into ⚙. */
	compact?: boolean;
	portalRoot?: HTMLElement | null;
	/** Compare: the longer side's duration for the clock. */
	duration?: number;
	/** Compare: the side whose sound plays, for the volume key. */
	audioStore?: PlayerStore;
	className?: string;
}) {
	const paused = usePlayerSelector(store, (state) => state.paused);
	const captions = usePlayerSelector(store, (state) => state.captions);
	const size = compact ? "icon" : "icon-sm";

	return (
		<div
			role="toolbar"
			aria-label="Player controls"
			data-slot="player-control-bar"
			className={cn(
				"@container flex h-(--control-bar-height) min-w-0 items-center gap-1 px-3 text-foreground max-lg:gap-0 max-lg:px-1",
				compact && "h-12",
				className,
			)}
		>
			{ready ? (
				<>
					<KeyTooltip label={paused ? "Play" : "Pause"} shortcut="Space">
						<Button
							variant="ghost"
							size={size}
							aria-label={paused ? "Play" : "Pause"}
							className={ICON_KEY}
							onClick={commands.toggle}
						>
							{paused ? <PlayIcon weight="fill" /> : <PauseIcon weight="fill" />}
						</Button>
					</KeyTooltip>
					<KeyTooltip label="Previous frame" shortcut="←">
						<Button
							variant="ghost"
							size={size}
							aria-label="Previous frame"
							className={ICON_KEY}
							onClick={() => commands.step(-1)}
						>
							<CaretLeftIcon />
						</Button>
					</KeyTooltip>
					<KeyTooltip label="Next frame" shortcut="→">
						<Button
							variant="ghost"
							size={size}
							aria-label="Next frame"
							className={ICON_KEY}
							onClick={() => commands.step(1)}
						>
							<CaretRightIcon />
						</Button>
					</KeyTooltip>
				</>
			) : null}
			<TimecodeButton
				className="max-md:h-11 max-md:px-1"
				store={store}
				duration={duration}
				frameRate={frameRate}
				withHours={withHours}
				disabled={!ready}
			/>
			<div className="min-w-0 flex-1" />
			{ready ? (
				<>
					{compact ? null : <VolumeControl store={audioStore ?? store} commands={commands} />}
					{extra}
					{compact ? (
						<SettingsMenu store={store} commands={commands} quality={quality} portalRoot={portalRoot} />
					) : (
						<>
							<SpeedMenu store={store} commands={commands} portalRoot={portalRoot} />
							{captions !== "none" ? (
								<KeyTooltip label="Captions" shortcut="S">
									<Button
										variant="ghost"
										size={size}
										aria-label="Captions"
										aria-pressed={captions === "on"}
										className={ICON_KEY}
										onClick={commands.toggleCaptions}
									>
										<ClosedCaptionsIcon />
									</Button>
								</KeyTooltip>
							) : null}
							{quality ? <QualityMenu quality={quality} portalRoot={portalRoot} /> : null}
						</>
					)}
				</>
			) : null}
			<KeyTooltip label={fullscreen ? "Exit full screen" : "Full screen"} shortcut="F">
				<Button
					variant="ghost"
					size={size}
					aria-label={fullscreen ? "Exit full screen" : "Full screen"}
					className={ICON_KEY}
					onClick={onToggleFullscreen}
				>
					{fullscreen ? <ArrowsReduceIcon /> : <ArrowsExpandIcon />}
				</Button>
			</KeyTooltip>
		</div>
	);
}
