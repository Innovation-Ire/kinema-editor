import { Link } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { LinkBreakIcon, LinkIcon, MagnifyingGlassIcon } from "#/components/icons/icons.tsx";
import { LoadMoreSentinel } from "#/components/kit/load-more-sentinel.tsx";
import { SheetDialog } from "#/components/kit/sheet-dialog.tsx";
import { MediaThumbnail } from "#/components/molecules/media/media-thumbnail.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Checkbox } from "#/components/ui/checkbox.tsx";
import { Input } from "#/components/ui/input.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import { toastApiError } from "#/lib/api-errors.ts";
import { useRawClips, useSetLinkedVideos, versionLabel } from "#/lib/queries/video.ts";
import type { Video, VideoExpanded } from "#shared/contract.ts";
import { formatDuration } from "#shared/timecode.ts";
import { formatBytes } from "./format.ts";

/* Cuts list the raw clips they were edited from ("Source footage"), with a
   picker over every raw clip in the team, searched on the server and paged
   as the list scrolls; raw clips list the cuts made from them ("Used in"). */

function clipHint(video: Video) {
	return [
		formatDuration(video.durationSeconds) ?? "—",
		video.source.sizeBytes ? formatBytes(video.source.sizeBytes) : null,
	]
		.filter(Boolean)
		.join(" · ");
}

/** Waits for typing to pause before the value moves on. */
function useDebounced<T>(value: T, ms: number) {
	const [settled, setSettled] = useState(value);
	useEffect(() => {
		const timer = window.setTimeout(() => setSettled(value), ms);
		return () => window.clearTimeout(timer);
	}, [value, ms]);
	return settled;
}

const SEARCH_DEBOUNCE_MS = 250;

function LinkPicker({
	open,
	onOpenChange,
	video,
	linked,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	video: Video;
	linked: Video[];
}) {
	const linkedIds = useMemo(() => linked.map((clip) => clip.id), [linked]);
	const setLinked = useSetLinkedVideos(video.id);
	const [selected, setSelected] = useState<Set<string>>(() => new Set(linkedIds));
	const [search, setSearch] = useState("");
	const [wasOpen, setWasOpen] = useState(open);
	if (open !== wasOpen) {
		setWasOpen(open);
		if (open) {
			setSelected(new Set(linkedIds));
			setSearch("");
		}
	}
	const query = useDebounced(search.trim(), SEARCH_DEBOUNCE_MS);
	const clips = useRawClips(query, { enabled: open });

	/* Unfiltered, the clips already linked lead (checked), including any
	   older than the newest clips the server lists. A search shows just its
	   matches, still checked if they're linked. */
	const visible = useMemo<VideoExpanded[]>(() => {
		const results = clips.data?.pages.flatMap((page) => page.data) ?? [];
		if (query) return results;
		const isLinked = (clip: VideoExpanded) => linkedIds.includes(clip.id);
		const listed = new Set(results.map((clip) => clip.id));
		const missing = linked.filter((clip) => !listed.has(clip.id));
		return [...results.filter(isLinked), ...missing, ...results.filter((clip) => !isLinked(clip))];
	}, [clips.data, query, linked, linkedIds]);

	const changed = selected.size !== linkedIds.length || linkedIds.some((id) => !selected.has(id));

	return (
		<SheetDialog
			open={open}
			onOpenChange={onOpenChange}
			width="lg"
			title="Link source footage"
			description="Pick the raw clips this cut was edited from. Anyone can then jump from the cut to the originals."
			confirmLabel={
				selected.size === 0
					? "Link clips"
					: selected.size === 1
						? "Link 1 clip"
						: `Link ${selected.size} clips`
			}
			confirmDisabled={!changed || selected.size === 0}
			pending={setLinked.isPending}
			onConfirm={() =>
				setLinked.mutate([...selected], {
					onSuccess: () => onOpenChange(false),
					onError: (error) => toastApiError("Couldn’t save the links", error),
				})
			}
		>
			<div className="relative">
				<MagnifyingGlassIcon className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-faint-foreground" />
				<Input
					type="search"
					aria-label="Search raw clips"
					placeholder="Search raw clips by name…"
					value={search}
					onChange={(event) => setSearch(event.target.value)}
					className="pl-8.5"
				/>
			</div>
			<div
				className="-mx-2 max-h-[min(24rem,50dvh)] overflow-y-auto overscroll-contain"
				aria-busy={clips.isFetching || search.trim() !== query || undefined}
			>
				{clips.isPending ? (
					<div key="loading" className="flex flex-col gap-2 px-2" aria-hidden>
						{[0, 1, 2, 3].map((row) => (
							<Skeleton key={row} className="h-10" />
						))}
					</div>
				) : clips.isError ? (
					<div className="flex items-center justify-between gap-3 px-2 text-small text-muted-foreground">
						Couldn’t load the team’s raw clips.
						<Button size="xs" onClick={() => void clips.refetch()}>
							Try again
						</Button>
					</div>
				) : visible.length === 0 ? (
					<p className="px-2 py-6 text-center text-small text-muted-foreground">
						{query ? "No raw clips match." : "This team has no raw clips yet."}
					</p>
				) : (
					<ul className="flex flex-col">
						{visible.map((clip) => (
							<li key={clip.id}>
								{/* biome-ignore lint/a11y/noLabelWithoutControl: Checkbox (Base UI) renders its native input inside this label */}
								<label className="flex cursor-pointer items-center gap-3 rounded-md px-2 py-2 hover:bg-state-hover">
									<Checkbox
										checked={selected.has(clip.id)}
										onCheckedChange={(checked) =>
											setSelected((current) => {
												const next = new Set(current);
												if (checked) next.add(clip.id);
												else next.delete(clip.id);
												return next;
											})
										}
									/>
									<span className="flex min-w-0 flex-1 flex-col">
										<span className="truncate text-regular font-medium text-foreground">{clip.title}</span>
										<span className="truncate text-mini text-muted-foreground">
											{[(clip.folder?.path ?? []).map((crumb) => crumb.name).join(" / "), clipHint(clip)]
												.filter(Boolean)
												.join(" · ")}
										</span>
									</span>
								</label>
							</li>
						))}
						{clips.hasNextPage && !clips.isFetchingNextPage ? (
							<li>
								<LoadMoreSentinel onReach={() => void clips.fetchNextPage()} />
							</li>
						) : null}
					</ul>
				)}
			</div>
		</SheetDialog>
	);
}

/** The Info tab's "Source footage" (cuts) or "Used in" (raw clips) section:
 * 44px rows with a 48×27 still, the name and one muted line. */
export function LinkedFootage({
	video,
	linked,
	teamSlug,
	canEdit,
}: {
	video: Video;
	linked: Video[];
	teamSlug: string;
	canEdit: boolean;
}) {
	const [picking, setPicking] = useState(false);
	const setLinked = useSetLinkedVideos(video.id);
	const isCut = video.kind === "cut";
	if (!isCut && linked.length === 0) return null;
	const linkedIds = linked.map((clip) => clip.id);

	return (
		<section aria-labelledby={`linked-${video.id}`} className="flex flex-col gap-1">
			<div className="flex h-6 items-center justify-between gap-2">
				<h3 id={`linked-${video.id}`} className="text-mini font-medium text-muted-foreground">
					{isCut ? "Source footage" : "Used in"}
				</h3>
				{isCut && canEdit ? (
					<Button variant="ghost" size="xs" onClick={() => setPicking(true)}>
						<LinkIcon />
						Link clips
					</Button>
				) : null}
			</div>
			{linked.length === 0 ? (
				<p className="text-small text-muted-foreground">No raw clips linked yet.</p>
			) : (
				<ul className="flex flex-col">
					{linked.map((clip) => (
						<li key={clip.id} className="group/clip flex h-11 min-w-0 items-center gap-2.5">
							<MediaThumbnail video={clip} className="aspect-video w-12 shrink-0 rounded-xs" />
							<div className="flex min-w-0 flex-1 flex-col">
								<Link
									to="/t/$teamSlug/v/$videoId"
									params={{ teamSlug, videoId: clip.id }}
									className="truncate text-regular text-foreground hover:underline hover:decoration-foreground/30 hover:underline-offset-[3px]"
								>
									{clip.title}
								</Link>
								<span className="truncate text-mini text-muted-foreground">
									{clip.kind === "cut"
										? [versionLabel(clip), clipHint(clip)].filter(Boolean).join(" · ")
										: [clip.source.filename, clipHint(clip)].filter(Boolean).join(" · ")}
								</span>
							</div>
							{isCut && canEdit ? (
								<KeyTooltip label="Unlink">
									<Button
										variant="ghost"
										size="icon-xs"
										aria-label={`Unlink ${clip.title}`}
										disabled={setLinked.isPending}
										onClick={() =>
											setLinked.mutate(
												linkedIds.filter((id) => id !== clip.id),
												{ onError: (error) => toastApiError("Couldn’t unlink", error) },
											)
										}
									>
										<LinkBreakIcon />
									</Button>
								</KeyTooltip>
							) : null}
						</li>
					))}
				</ul>
			)}
			{isCut && canEdit ? (
				<LinkPicker open={picking} onOpenChange={setPicking} video={video} linked={linked} />
			) : null}
		</section>
	);
}
