import { keepPreviousData, queryOptions, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { type KeyboardEvent, type ReactNode, useDeferredValue, useEffect, useState } from "react";
import {
	CaretRightIcon,
	ChatCircleTextIcon,
	DesktopIcon,
	FolderIcon,
	MagnifyingGlassIcon,
	MicrophoneIcon,
	MoonIcon,
	SunIcon,
} from "#/components/icons/icons.tsx";
import { MediaThumbnail } from "#/components/molecules/media/media-thumbnail.tsx";
import {
	Command,
	CommandDialog,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandList,
} from "#/components/ui/command.tsx";
import { Kbd, ShortcutKeys } from "#/components/ui/kbd.tsx";
import { api, queryString } from "#/lib/api.ts";
import { commandMatches, useCommandGroups, useRegisterCommands } from "#/lib/commands.ts";
import { recentVideosQueryOptions } from "#/lib/queries/videos.ts";
import { shortcutKeycaps } from "#/lib/shortcuts.ts";
import { setTheme } from "#/lib/theme.tsx";
import { cn } from "#/lib/utils.ts";
import {
	type Breadcrumb,
	type ListResponse,
	QUERY_KEYS,
	type SearchHit,
	type Video,
	type VideoExpanded,
} from "#shared/contract.ts";
import { timecodeParts } from "#shared/timecode.ts";
import { projectPath, teamPath, videoPath } from "./paths.ts";

/* ⌘K: go anywhere, run any command,
   search everything.

   - Empty: the page's commands ("In this folder"), the shell's ("Go to",
     "Theme"), then Recent videos with thumbnails.
   - Typing filters the commands and searches the team on the server:
     Folders, Videos, Comments and Spoken on every key (the request a key
     replaces is cancelled), and Moments (timed hits in the picture and
     speech from the media index; Enter opens the video at that time),
     debounced, since each one embeds the query. Search results are already matched by the server, so
     they aren't filtered again.
   - Tab on a folder scopes the search into it ("Search in Launch film");
     Backspace on an empty field leaves the scope. ⌘Enter opens a row that
     goes somewhere in a new tab.
   - No motion: it opens and closes in the frame the key is pressed.

   The highlighted row is controlled here. Results arrive after the
   keystroke that asked for them, and cmdk keeps a stale highlight when the
   rows under it are replaced. So whenever the rows change, the first one
   is highlighted. CommandDialog doesn't pass a value to its own Command,
   so the palette nests a controlled Command inside it. */

const DEBOUNCE_MS = 150;
const SEARCH_LIMIT = 30;
const MOMENTS_LIMIT = 6;
const RECENT_LIMIT = 6;

type Scope = { id: string; name: string };

function useDebounced(value: string, delay: number) {
	const [debounced, setDebounced] = useState(value);
	useEffect(() => {
		const timer = window.setTimeout(() => setDebounced(value), delay);
		return () => window.clearTimeout(timer);
	}, [value, delay]);
	return debounced;
}

function searchOptions(q: string, scope: Scope | null, types: string | null, limit: number) {
	return queryOptions({
		queryKey: [...QUERY_KEYS.search(q), scope?.id ?? null, types] as const,
		queryFn: ({ signal }) =>
			api<ListResponse<SearchHit>>(
				`/api/search${queryString({ q, limit, ancestor: scope?.id, types: types ?? undefined })}`,
				{ signal },
			),
		enabled: q.length > 0,
		staleTime: 15_000,
		placeholderData: keepPreviousData,
	});
}

/* A scope with nothing typed: the folder's newest videos. */
function scopedRecentOptions(scope: Scope | null) {
	return queryOptions({
		queryKey: QUERY_KEYS.videos(`palette-recent:${scope?.id ?? ""}`),
		queryFn: ({ signal }) =>
			api<ListResponse<Video>>(
				`/api/videos${queryString({ ancestor: scope?.id, sort: "recent", limit: 8 })}`,
				{
					signal,
				},
			),
		enabled: scope !== null,
	});
}

function trail(breadcrumbs: readonly Breadcrumb[], selfId: string) {
	const names = breadcrumbs.filter((crumb) => crumb.id !== selfId).map((crumb) => crumb.name);
	return names.length > 0 ? names.join(" / ") : null;
}

const clock = (t: number | null) => (t === null ? null : timecodeParts(t, null).clock);

const SOURCE_LABELS: Record<NonNullable<SearchHit["source"]>, string> = {
	visual: "Picture",
	speech: "Speech",
	tag: "Tag",
	person: "Person",
};

/* One row, whatever it is. `href` rows open in a new tab on ⌘Enter;
   `scope` rows take Tab. */
type Row = {
	value: string;
	icon: ReactNode;
	title: string;
	trail?: string | null;
	shortcut?: string;
	href?: string;
	scope?: Scope;
	run: () => void;
};
type Group = { heading: string; rows: Row[] };

const THUMB =
	"relative block h-5.5 w-10 shrink-0 overflow-clip rounded-xs bg-muted outline-1 -outline-offset-1 outline-(--media-outline)";

export function CommandPalette({
	open,
	onOpenChange,
	teamSlug,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	teamSlug: string;
}) {
	const navigate = useNavigate();
	const [query, setQuery] = useState("");
	const [scope, setScope] = useState<Scope | null>(null);
	const trimmed = query.trim();
	const deferred = useDeferredValue(trimmed);
	const debounced = useDeferredValue(useDebounced(trimmed, DEBOUNCE_MS));
	const searching = open && trimmed.length > 0 ? deferred : "";
	const searchingMoments = open && trimmed.length > 0 ? debounced : "";
	const search = useQuery(searchOptions(searching, scope, null, SEARCH_LIMIT));
	/* The media index answers separately, so its slower search never holds
	   up names; a team without it (or a key without media:read) just has no
	   Moments. */
	const moments = useQuery({
		...searchOptions(searchingMoments, scope, "frames,speech,shots", MOMENTS_LIMIT),
		retry: false,
	});
	const recent = useQuery({ ...recentVideosQueryOptions(RECENT_LIMIT), enabled: open && scope === null });
	const scopedRecent = useQuery({ ...scopedRecentOptions(scope), enabled: open && scope !== null });

	useRegisterCommands(
		"Theme",
		[
			{
				id: "theme.light",
				label: "Light theme",
				icon: <SunIcon />,
				keywords: ["theme", "appearance"],
				run: () => setTheme("light"),
			},
			{
				id: "theme.dark",
				label: "Dark theme",
				icon: <MoonIcon />,
				keywords: ["theme", "appearance"],
				run: () => setTheme("dark"),
			},
			{
				id: "theme.system",
				label: "Match system theme",
				icon: <DesktopIcon />,
				keywords: ["theme", "appearance", "auto"],
				run: () => setTheme("system"),
			},
		],
		{ scope: "global" },
	);
	const registered = useCommandGroups();

	const reset = () => {
		setQuery("");
		setScope(null);
	};
	const close = () => {
		onOpenChange(false);
		reset();
	};
	const go = (to: string) => {
		close();
		void navigate({ to });
	};

	const videoRow = (
		video: Pick<Video, "id" | "status" | "title">,
		rowTrail: string | null,
		value: string,
	): Row => {
		const href = videoPath(teamSlug, video.id);
		return {
			value,
			icon: (
				<span className={cn(THUMB, "[&_svg]:size-3!")}>
					<MediaThumbnail video={video} />
				</span>
			),
			title: video.title,
			trail: rowTrail,
			href,
			run: () => go(href),
		};
	};

	/* A comment, transcript or moment opens its video at the moment. */
	const momentHref = (hit: SearchHit) => {
		const videoId = hit.comment?.videoId ?? hit.videoId ?? hit.video?.id ?? hit.id;
		const params = new URLSearchParams();
		if (hit.comment) params.set("comment", hit.comment.id);
		if (hit.t !== null) params.set("t", hit.t.toFixed(3));
		return `${videoPath(teamSlug, videoId)}?${params}`;
	};
	const hitValue = (hit: SearchHit) => `${hit.type}:${hit.id}:${hit.t ?? ""}:${hit.source ?? ""}`;
	const momentRow = (hit: SearchHit, icon: ReactNode, title: string): Row => {
		const href = momentHref(hit);
		return { value: hitValue(hit), icon, title, href, run: () => go(href) };
	};

	const groups: Group[] = [];
	if (scope === null) {
		for (const group of registered) {
			const commands = trimmed
				? group.commands.filter((command) => commandMatches(command, trimmed))
				: group.commands;
			groups.push({
				heading: group.heading,
				rows: commands.map((command) => ({
					value: `cmd:${group.heading}:${command.id}`,
					icon: command.icon,
					title: command.label,
					trail: command.hint ?? null,
					shortcut: command.shortcut,
					run: () => {
						close();
						command.run();
					},
				})),
			});
		}
	}
	if (trimmed) {
		const results = deferred ? (search.data?.data ?? []) : [];
		const momentHits = debounced && !moments.isError ? (moments.data?.data ?? []) : [];
		groups.push(
			{
				heading: "Folders",
				rows: results
					.filter((hit) => hit.type === "folder")
					.map((hit) => {
						const href = projectPath(teamSlug, hit.id);
						return {
							value: hitValue(hit),
							icon: <FolderIcon className="text-muted-foreground" />,
							title: hit.title,
							trail: trail(hit.path, hit.id),
							href,
							scope: { id: hit.id, name: hit.title },
							run: () => go(href),
						};
					}),
			},
			{
				heading: "Videos",
				rows: results
					.filter((hit) => hit.type === "video")
					.map((hit) =>
						videoRow(
							hit.video ?? { id: hit.id, status: "ready", title: hit.title },
							trail(hit.path, hit.id),
							hitValue(hit),
						),
					),
			},
			{
				heading: "Comments",
				rows: results
					.filter((hit) => hit.type === "comment" && hit.comment)
					.map((hit) => ({
						...momentRow(
							hit,
							<ChatCircleTextIcon className="text-muted-foreground" />,
							hit.snippet ?? hit.comment?.text ?? hit.title,
						),
						trail: [hit.title, clock(hit.t)].filter(Boolean).join(" · ") || null,
					})),
			},
			{
				heading: "Spoken",
				rows: results
					.filter((hit) => hit.type === "transcript")
					.map((hit) => ({
						...momentRow(hit, <MicrophoneIcon className="text-muted-foreground" />, hit.snippet ?? hit.title),
						trail: [hit.title, clock(hit.t)].filter(Boolean).join(" · ") || null,
					})),
			},
			{
				heading: "Moments",
				rows: momentHits.map((hit) => ({
					...momentRow(
						hit,
						<span className={THUMB}>
							{hit.thumbnailUrl ? (
								<img src={hit.thumbnailUrl} alt="" loading="lazy" className="size-full object-cover" />
							) : null}
						</span>,
						[
							clock(hit.t),
							hit.source ? SOURCE_LABELS[hit.source] : null,
							hit.snippet ? `“${hit.snippet}”` : null,
						]
							.filter(Boolean)
							.join(" · ") || hit.title,
					),
					value: `moment:${hitValue(hit)}`,
					trail: hit.title,
				})),
			},
		);
	} else if (scope === null) {
		const recentVideos: VideoExpanded[] = recent.data?.data ?? [];
		groups.push({
			heading: "Recent",
			rows: recentVideos.map((video) => videoRow(video, video.folder?.name ?? null, `recent:${video.id}`)),
		});
	} else {
		groups.push({
			heading: `Newest in ${scope.name}`,
			rows: (scopedRecent.data?.data ?? []).map((video) => videoRow(video, null, `scoped:${video.id}`)),
		});
	}
	const found = groups.some((group) => group.rows.length > 0);
	/* Last, whatever matched: the search page, with every kind of hit. */
	if (trimmed) {
		const params = new URLSearchParams({ q: trimmed });
		if (scope) params.set("in", scope.id);
		const href = `${teamPath(teamSlug)}/search?${params}`;
		groups.push({
			heading: "Search",
			rows: [
				{
					value: "search-all",
					icon: <MagnifyingGlassIcon className="text-muted-foreground" />,
					title: `Search all results for “${trimmed}”`,
					trail: scope ? `in ${scope.name}` : null,
					href,
					run: () => go(href),
				},
			],
		});
	}
	const visibleGroups = groups.filter((group) => group.rows.length > 0);
	const rows = visibleGroups.flatMap((group) => group.rows);

	const values = rows.map((row) => row.value);
	const rowsKey = values.join(" ");
	const [highlight, setHighlight] = useState({ rowsKey, value: values[0] ?? "" });
	let highlighted = highlight.value;
	if (highlight.rowsKey !== rowsKey) {
		highlighted = values[0] ?? "";
		setHighlight({ rowsKey, value: highlighted });
	}
	if (!values.includes(highlighted)) highlighted = values[0] ?? "";
	const current = rows.find((row) => row.value === highlighted);

	const settled = !search.isFetching && deferred === trimmed;

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && current?.href) {
			event.preventDefault();
			window.open(current.href, "_blank", "noopener");
			return;
		}
		if (event.key === "Tab" && !event.shiftKey && current?.scope) {
			event.preventDefault();
			setScope(current.scope);
			setQuery("");
			return;
		}
		if (event.key === "Backspace" && query === "" && scope) {
			event.preventDefault();
			setScope(null);
		}
	};

	return (
		<CommandDialog
			open={open}
			onOpenChange={(next) => {
				onOpenChange(next);
				if (!next) reset();
			}}
			title="Search"
			description="Run a command, or find a folder, a video or a moment"
			showCloseButton={false}
			/* No motion: ⌘K is pressed a hundred times a day. */
			className="transition-none sm:max-w-160"
		>
			<Command
				label="Search"
				shouldFilter={false}
				value={highlighted}
				onValueChange={(value) => setHighlight({ rowsKey, value })}
				onKeyDown={onKeyDown}
				className="bg-transparent [--corner-child-radius:calc(var(--radius-xl)-var(--spacing)*2)] **:data-[slot=command-input-wrapper]:h-12! [&_[cmdk-input]]:h-12! [&_[cmdk-item]]:h-9 [&_[cmdk-item]]:py-0! [&_[cmdk-item]_svg]:size-4! [&_[cmdk-group-heading]]:flex [&_[cmdk-group-heading]]:h-7 [&_[cmdk-group-heading]]:items-center [&_[cmdk-group-heading]]:text-mini [&_[cmdk-group-heading]]:font-medium max-md:[&_[cmdk-item]]:h-11"
			>
				<CommandInput
					value={query}
					onValueChange={setQuery}
					placeholder={scope ? `Search in ${scope.name}…` : "Search or type a command…"}
					leading={
						<span aria-hidden="true" className="flex shrink-0 items-center gap-1.5 text-muted-foreground">
							<MagnifyingGlassIcon className="size-4" />
							{scope ? (
								<span className="flex max-w-48 items-center gap-1 rounded-sm bg-control px-1.5 py-0.5 text-mini font-medium text-foreground">
									<span className="truncate">{scope.name}</span>
									<CaretRightIcon className="size-3 shrink-0 text-muted-foreground" />
								</span>
							) : null}
						</span>
					}
				/>
				<CommandList
					className="[--command-list-max:60dvh]"
					/* Which query the server results answer (absent while the last query's stay up). */
					data-results-for={searching && search.data && !search.isPlaceholderData ? searching : undefined}
				>
					{trimmed && search.isError && settled ? (
						<div role="alert" className="px-4 py-6 text-center text-regular text-muted-foreground">
							Couldn’t search right now. Try again in a moment.
						</div>
					) : null}
					{trimmed && !search.isError && settled && !found ? (
						/* Not CommandEmpty: the "Search all results" row is always there. */
						<output className="block py-6 text-center text-regular text-muted-foreground">
							Nothing matches “{trimmed}”{scope ? ` in ${scope.name}` : ""}
						</output>
					) : null}
					{trimmed && !found && !settled ? (
						<div
							key="searching"
							className="loading-reveal px-4 py-6 text-center text-regular text-muted-foreground"
						>
							Searching…
						</div>
					) : null}
					{visibleGroups.map((group) => (
						<CommandGroup key={group.heading} heading={group.heading}>
							{group.rows.map((row) => (
								<CommandItem key={row.value} value={row.value} onSelect={row.run}>
									{row.icon}
									<span className="flex min-w-0 flex-1 items-baseline gap-2">
										<span className="min-w-0 truncate">{row.title}</span>
										{row.trail ? (
											<span className="min-w-0 shrink truncate text-mini text-muted-foreground">
												{row.trail}
											</span>
										) : null}
									</span>
									{row.shortcut ? (
										<ShortcutKeys {...shortcutKeycaps(row.shortcut)} size="sm" className="ml-auto" />
									) : null}
								</CommandItem>
							))}
						</CommandGroup>
					))}
				</CommandList>
				<div
					aria-hidden
					className="flex h-8 items-center gap-4 border-t border-border/50 px-4 text-mini text-muted-foreground max-md:hidden"
				>
					<FooterKey keys={["↑", "↓"]} label="move" />
					<FooterKey keys={["↵"]} label="open" />
					<FooterKey keys={["⌘", "↵"]} label="new tab" />
					<FooterKey keys={["⇥"]} label="search inside" className={cn(!current?.scope && "opacity-50")} />
					<FooterKey keys={["esc"]} label="close" className="ml-auto" />
				</div>
			</Command>
		</CommandDialog>
	);
}

function FooterKey({ keys, label, className }: { keys: string[]; label: string; className?: string }) {
	return (
		<span className={cn("flex items-center gap-1.5", className)}>
			<span className="flex items-center gap-0.5">
				{keys.map((key) => (
					<Kbd key={key} size="sm">
						{key}
					</Kbd>
				))}
			</span>
			{label}
		</span>
	);
}
