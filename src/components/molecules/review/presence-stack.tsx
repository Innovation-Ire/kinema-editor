import { PauseIcon, PlayIcon } from "#/components/icons/icons.tsx";
import { Avatar, AvatarFallback, AvatarImage } from "#/components/ui/avatar.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "#/components/ui/popover.tsx";
import { initials } from "#/components/video/format.ts";
import { Timecode } from "#/components/video/timecode.tsx";
import type { PresenceViewer } from "#shared/contract.ts";

/* Who else has this video open: up to three 20px faces overlapping by 6px, then "+4".
   Someone playing gets a ring in the ready ink. Opening it lists everyone
   with where their playhead is, and jumps you there. One row per person,
   even with the video open in two tabs. */

const MAX_FACES = 3;

export function dedupeViewers(viewers: readonly PresenceViewer[], selfId: string | undefined) {
	const byUser = new Map<string, PresenceViewer>();
	for (const viewer of viewers) {
		if (viewer.user.id === selfId) continue;
		const seen = byUser.get(viewer.user.id);
		// Prefer the tab that is playing.
		if (!seen || (!seen.isPlaying && viewer.isPlaying)) byUser.set(viewer.user.id, viewer);
	}
	return [...byUser.values()];
}

export function PresenceStack({
	viewers,
	frameRate,
	withHours,
	onSeek,
}: {
	viewers: readonly PresenceViewer[];
	frameRate: number | null;
	withHours: boolean;
	onSeek: (seconds: number) => void;
}) {
	if (viewers.length === 0) return null;
	const faces = viewers.slice(0, MAX_FACES);
	const overflow = viewers.length - faces.length;
	const names = viewers.map((viewer) => viewer.user.name).join(", ");

	return (
		<Popover>
			<PopoverTrigger
				render={
					<Button
						variant="ghost"
						size="sm"
						className="shrink-0 gap-0 px-1.5"
						aria-label={`Also watching: ${names}`}
					/>
				}
			>
				<span className="flex -space-x-1.5">
					{faces.map((viewer) => (
						<Avatar
							key={viewer.user.id}
							size={20}
							className={viewer.isPlaying ? "ring-2 ring-status-ready" : "ring-2 ring-background"}
						>
							<AvatarImage src={viewer.user.avatarUrl ?? undefined} />
							<AvatarFallback>{initials(viewer.user.name)}</AvatarFallback>
						</Avatar>
					))}
				</span>
				{overflow > 0 ? (
					<span className="ml-1.5 text-micro text-muted-foreground tabular-nums">+{overflow}</span>
				) : null}
			</PopoverTrigger>
			<PopoverContent align="end" className="w-72 p-1">
				<p className="px-2 pt-1.5 pb-1 text-mini font-medium text-muted-foreground">Also watching</p>
				<ul className="flex flex-col">
					{viewers.map((viewer) => (
						<li key={viewer.user.id} className="flex items-center gap-2.5 rounded-md px-2 py-1.5">
							<Avatar size={24}>
								<AvatarImage src={viewer.user.avatarUrl ?? undefined} />
								<AvatarFallback>{initials(viewer.user.name)}</AvatarFallback>
							</Avatar>
							<div className="flex min-w-0 flex-1 flex-col">
								<span className="truncate text-regular font-medium text-foreground">{viewer.user.name}</span>
								<span className="flex items-center gap-1 text-mini text-muted-foreground">
									{viewer.isPlaying ? (
										<PlayIcon weight="fill" className="size-3" />
									) : (
										<PauseIcon weight="fill" className="size-3" />
									)}
									<Timecode seconds={viewer.playheadSeconds} frameRate={frameRate} withHours={withHours} />
									<span className="sr-only">{viewer.isPlaying ? "playing" : "paused"}</span>
								</span>
							</div>
							<Button variant="ghost" size="xs" onClick={() => onSeek(viewer.playheadSeconds)}>
								Go there
							</Button>
						</li>
					))}
				</ul>
			</PopoverContent>
		</Popover>
	);
}
