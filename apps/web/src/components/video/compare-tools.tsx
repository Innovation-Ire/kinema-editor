import { type ReactNode, useRef, useState } from "react";
import { toast } from "sonner";
import { LinkBreakIcon, LinkIcon, MinusIcon, PlusIcon, XIcon } from "#/components/icons/icons.tsx";
import type { CompareSide } from "#/components/molecules/player/compare-stage.tsx";
import {
	type PlayerCommands,
	type PlayerStore,
	usePlayerSelector,
} from "#/components/molecules/player/player-store.ts";
import { type TimelineMarker, TimelineScrubber } from "#/components/molecules/player/timeline-scrubber.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Textarea } from "#/components/ui/textarea.tsx";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import { useComments, useCreateComment } from "#/lib/queries/comments.ts";
import { useWhoAmI } from "#/lib/queries/whoami.ts";
import { cn } from "#/lib/utils.ts";
import type { Video } from "#shared/contract.ts";
import { isPhoto } from "#shared/photos.ts";
import { formatTimecode } from "#shared/timecode.ts";

export const fit = { scale: 1, x: 0, y: 0 };
type View = typeof fit;
function bound(scale: number, offset: number) {
	const limit = (scale - 1) / 2;
	return Math.min(limit, Math.max(-limit, offset));
}
function zoom(view: View, factor: number, x = 0, y = 0) {
	const scale = Math.min(8, Math.max(1, view.scale * factor));
	return {
		scale,
		x: bound(scale, x + ((view.x - x) * scale) / view.scale),
		y: bound(scale, y + ((view.y - y) * scale) / view.scale),
	};
}

// Pan in fractions of each pane, keeping the same point in both images.
export function ComparePicture({
	view,
	onView,
	children,
}: {
	view: View;
	onView: (view: View) => void;
	children: ReactNode;
}) {
	const drag = useRef<{ x: number; y: number; start: View; id: number } | null>(null);
	const moved = useRef(false);
	const { x, y, scale } = view;
	return (
		<div
			className={cn(
				"absolute inset-0 overflow-clip",
				scale > 1 &&
					"cursor-grab touch-none active:cursor-grabbing [&_[data-slot=player-click-target]]:cursor-inherit",
			)}
			ref={(node) => {
				if (!node) return;
				function wheel(event: WheelEvent) {
					if (!node || event.ctrlKey) return;
					event.preventDefault();
					const box = node.getBoundingClientRect();
					onView(
						zoom(
							view,
							Math.exp(-event.deltaY * 0.003),
							(event.clientX - box.left) / box.width - 0.5,
							(event.clientY - box.top) / box.height - 0.5,
						),
					);
				}
				node.addEventListener("wheel", wheel, { passive: false });
				return () => node.removeEventListener("wheel", wheel);
			}}
			onPointerDown={(event) => {
				moved.current = false;
				if (scale === 1 || event.button !== 0) return;
				drag.current = { x: event.clientX, y: event.clientY, start: view, id: event.pointerId };
			}}
			onPointerMove={(event) => {
				const origin = drag.current;
				if (!origin || origin.id !== event.pointerId || !event.buttons) return;
				const dx = event.clientX - origin.x;
				const dy = event.clientY - origin.y;
				if (!moved.current && Math.hypot(dx, dy) < 3) return;
				moved.current = true;
				event.currentTarget.setPointerCapture(event.pointerId);
				const box = event.currentTarget.getBoundingClientRect();
				onView({
					scale,
					x: bound(scale, origin.start.x + dx / box.width),
					y: bound(scale, origin.start.y + dy / box.height),
				});
			}}
			onPointerUp={() => {
				drag.current = null;
			}}
			onPointerCancel={() => {
				drag.current = null;
			}}
			onClickCapture={(event) => {
				if (moved.current) {
					event.stopPropagation();
					moved.current = false;
				}
			}}
		>
			<div className="size-full" style={{ transform: `translate(${x * 100}%,${y * 100}%) scale(${scale})` }}>
				{children}
			</div>
		</div>
	);
}

export function CompareTools({
	linked,
	onLink,
	view,
	onView,
	inSheet,
}: {
	linked: boolean;
	onLink?: () => void;
	view: View;
	onView: (view: View) => void;
	inSheet: boolean;
}) {
	const iconSize = inSheet ? "icon-lg" : "icon-sm";
	return (
		<div
			className={cn(
				"flex items-center gap-2",
				inSheet && "w-full flex-wrap justify-between [&_button]:min-h-11 [&_button]:min-w-11",
			)}
		>
			{onLink ? (
				<KeyTooltip label={linked ? "Unlink playheads" : "Sync to the selected playhead"} shortcut="⇧L">
					<Button
						size={inSheet ? "lg" : "sm"}
						variant="ghost"
						aria-label="Link playback"
						aria-pressed={linked}
						className="gap-2 px-2 text-small text-muted-foreground aria-pressed:text-foreground"
						onClick={onLink}
					>
						{linked ? <LinkIcon className="size-4" /> : <LinkBreakIcon className="size-4" />}
						<span className={inSheet ? undefined : "@max-[930px]:hidden"}>
							{linked ? "Linked" : "Independent"}
						</span>
					</Button>
				</KeyTooltip>
			) : null}
			<div className="flex items-center rounded-control-sm bg-inset">
				<Button
					variant="ghost"
					size={iconSize}
					aria-label="Zoom out"
					disabled={view.scale <= 1}
					onClick={() => onView(zoom(view, 1 / 1.5))}
				>
					<MinusIcon />
				</Button>
				<KeyTooltip label="Fit both pictures" shortcut="0">
					<Button
						variant="ghost"
						size={inSheet ? "lg" : "xs"}
						className="w-14 px-0 text-small tabular-nums"
						aria-label="Fit both pictures"
						onClick={() => onView(fit)}
					>
						{view.scale === 1 ? "Fit" : `${Math.round(100 * view.scale)}%`}
					</Button>
				</KeyTooltip>
				<Button
					variant="ghost"
					size={iconSize}
					aria-label="Zoom in"
					disabled={view.scale >= 8}
					onClick={() => onView(zoom(view, 1.5))}
				>
					<PlusIcon />
				</Button>
			</div>
		</div>
	);
}

export function IndependentTimeline({
	name,
	selected,
	video,
	store,
	commands,
	markers,
	onSelect,
}: {
	name: CompareSide;
	selected: boolean;
	video: Video;
	store: PlayerStore;
	commands: PlayerCommands;
	markers: TimelineMarker[];
	onSelect: () => void;
}) {
	const ready = usePlayerSelector(store, (s) => s.ready);

	const time = usePlayerSelector(store, (s) =>
		formatTimecode(s.currentTime, video.frameRate, s.duration >= 3600),
	);
	return (
		<div
			className={cn(
				"flex items-center gap-2 px-3 py-0.5 max-md:min-h-11",
				selected ? "text-foreground" : "text-muted-foreground",
			)}
		>
			<span
				className={cn(
					"grid size-5 place-items-center rounded-xs text-mini font-medium",
					selected ? "bg-foreground text-background" : "bg-white/10",
				)}
			>
				{name}
			</span>
			<span className="font-mono text-mini tabular-nums">{time}</span>
			<div className="min-w-0 flex-1">
				<TimelineScrubber
					label={`Seek ${name}`}
					store={store}
					frameRate={video.frameRate}
					withHours={(video.durationSeconds ?? 0) >= 3600}
					disabled={!ready}
					markers={markers}
					onSeek={(seconds) => {
						onSelect();
						commands.seek(seconds);
					}}
					onScrubStart={() => {
						onSelect();
						commands.pause();
					}}
					onMarker={(id) => {
						const marker = markers.find((m) => m.id === id);
						if (marker) {
							onSelect();
							commands.pause();
							commands.seek(marker.time);
						}
					}}
				/>
			</div>
		</div>
	);
}

export function CompareComments({
	label,
	active,
	video,
	store,

	onClose,
	onSeek,
	onPause,
}: {
	label: string;
	active: CompareSide;
	video: Video;
	store: PlayerStore;

	onClose: () => void;
	onSeek: (seconds: number) => void;
	onPause: () => void;
}) {
	const author = useWhoAmI().data?.user;
	const comments = useComments(video.id);
	const create = useCreateComment(video.id, author);
	const [drafts, setDrafts] = useState<Record<string, string>>({});
	const text = drafts[video.id] ?? "";
	const time = usePlayerSelector(store, (state) =>
		formatTimecode(state.currentTime, video.frameRate, state.duration >= 3600),
	);
	const photo = isPhoto(video.codec);
	const entries = comments.data?.data ?? [];

	return (
		<aside
			className="flex min-h-0 w-(--panel-side-width) shrink-0 flex-col bg-card text-small hairline-l max-lg:w-80 max-md:w-full max-md:flex-1"
			aria-label="Version comments"
		>
			<div className="flex h-12 shrink-0 items-center gap-2 pr-2 pl-4 hairline-b">
				<span className="font-medium">Comments</span>
				<span className="min-w-0 flex-1 truncate text-muted-foreground">{label}</span>
				<Button
					variant="ghost"
					size="icon-sm"
					className="max-md:size-11"
					aria-label="Close comments"
					onClick={onClose}
				>
					<XIcon />
				</Button>
			</div>
			<div className="min-h-0 flex-1 overflow-y-auto p-2">
				{comments.isError ? (
					<Button variant="ghost" size="sm" onClick={() => void comments.refetch()}>
						Retry comments
					</Button>
				) : null}
				{comments.data && !entries.length ? (
					<p className="px-2 py-4 text-muted-foreground">No comments on {label}.</p>
				) : null}
				{entries.map((comment) => (
					<Button
						key={comment.id}
						size={null}
						variant="ghost"
						className={cn(
							"flex w-full flex-col items-start gap-1.5 rounded-lg px-2 py-3 text-left text-small whitespace-normal",
							comment.parentId && "pl-6",
						)}
						onClick={() => onSeek(comment.timestampSeconds)}
					>
						<span className="flex w-full items-center gap-2">
							<span className="truncate font-medium">{comment.author.name}</span>
							{comment.resolved ? <span className="text-mini text-muted-foreground">Resolved</span> : null}
							{!photo ? (
								<span className="ml-auto font-mono text-mini text-muted-foreground">
									{formatTimecode(
										comment.timestampSeconds,
										video.frameRate,
										(video.durationSeconds ?? 0) >= 3600,
									)}
								</span>
							) : null}
						</span>
						<span className="max-w-full font-normal break-words">{comment.text || "Attachment"}</span>
					</Button>
				))}
			</div>
			<form
				className="flex flex-col gap-2 p-3 hairline-t max-md:pb-[max(--spacing(3),env(safe-area-inset-bottom))]"
				onSubmit={(event) => {
					event.preventDefault();
					if (!text.trim() || create.isPending) return;
					create.mutate(
						{ text: text.trim(), timestampSeconds: photo ? 0 : store.get().currentTime },
						{
							onSuccess: () => setDrafts((old) => ({ ...old, [video.id]: "" })),
							onError: (error) => toast.error(error.message),
						},
					);
				}}
			>
				<Textarea
					rows={2}
					placeholder={`Comment on ${label}`}
					aria-label={`Comment on ${label}`}
					value={text}
					disabled={create.isPending || video.status !== "ready"}
					onFocus={onPause}
					onChange={(event) => setDrafts({ ...drafts, [video.id]: event.target.value })}
				/>
				<div className="flex items-center justify-between gap-2">
					<span className="truncate font-mono text-mini text-muted-foreground">
						{active}
						{photo ? "" : ` · ${time}`}
					</span>
					<Button
						type="submit"
						variant="primary"
						className="max-md:h-11"
						size="sm"
						disabled={create.isPending || !text.trim() || video.status !== "ready"}
					>
						Post to {active}
					</Button>
				</div>
			</form>
		</aside>
	);
}
