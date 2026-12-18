// The search page: the field in the header, scope tabs and filters in the
// toolbar, then one row per video with every hit inside it, under the
// folders whose names match.
//
// - Rows group the API's hits by video (search-results.ts): moments in the
//   picture and speech from the media index, spoken words, comments, and
//   the title. Each hit is a HitChip that opens the video at its moment;
//   the row opens the best one.
// - Tabs narrow the rows to one kind of hit (All, Visual, Speech,
//   Comments, Names); each tab's count is the rows it shows. Kind (cuts or
//   raw clips) and folder filters are chips in the toolbar. All of it is
//   in the URL.
// - Keyboard: / focuses the field, ↓ leaves it for the results, ↑↓ (or
//   J K) move between rows, → steps into a row's chips and ← back out,
//   Enter opens.
import { Link } from "@tanstack/react-router";
import {
	type KeyboardEvent,
	memo,
	type ReactNode,
	startTransition,
	useDeferredValue,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { toast } from "sonner";
import {
	type CollectionDraft,
	CreateCollectionDialog,
} from "#/components/collections/collection-dialogs.tsx";
import { useFolderOptions } from "#/components/collections/folder-options.ts";
import { FolderIcon, LinkIcon, MagnifyingGlassIcon, StackIcon } from "#/components/icons/icons.tsx";
import { RemovableChip } from "#/components/kit/removable-chip.tsx";
import { SegmentedControl } from "#/components/kit/segmented-control.tsx";
import { EmptyPanel } from "#/components/molecules/empty-panel.tsx";
import { FilterBar, type FilterField } from "#/components/molecules/filter-bar.tsx";
import { MediaThumbnail } from "#/components/molecules/media/media-thumbnail.tsx";
import { PageBody } from "#/components/molecules/page-body.tsx";
import { PageHeader } from "#/components/molecules/page-header.tsx";
import { PageToolbar } from "#/components/molecules/page-toolbar.tsx";
import { Highlight } from "#/components/molecules/search/hit-chip.tsx";
import { SearchField } from "#/components/molecules/search/search-field.tsx";
import { SearchResultRow } from "#/components/molecules/search/search-result-row.tsx";
import { videoPath } from "#/components/shell/paths.ts";
import { PageError } from "#/components/shell/route-states.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { useFolder } from "#/lib/queries/folders.ts";
import { useSearchResults } from "#/lib/queries/search.ts";
import { useCanEdit } from "#/lib/queries/whoami.ts";
import { useShortcuts } from "#/lib/shortcuts.ts";
import { isStandalone } from "#/lib/standalone.ts";
import { useDocumentTitle } from "#/lib/use-document-title.ts";
import { cn } from "#/lib/utils.ts";
import type { SearchHit, VideoKind } from "#shared/contract.ts";
import type { SmartFilter } from "#shared/schemas/selects.ts";
import {
	type FolderResult,
	groupResults,
	rowsForTab,
	SEARCH_TAB_LABELS,
	SEARCH_TABS,
	type SearchTab,
	tabCount,
	type VideoResult,
} from "./search-results.ts";

export type SearchPageSearch = { q?: string; tab?: SearchTab; kind?: VideoKind; in?: string };

const KIND_LABELS: Record<VideoKind, string> = { cut: "Cuts only", raw: "Raw clips only" };
const TAB_NOUNS: Record<SearchTab, string> = {
	all: "results",
	visual: "moments in the picture",
	speech: "spoken words",
	comments: "comments",
	names: "names",
};
/* Folders offered under + Filter from the results' own paths, before the tree's. */
const PATH_FOLDERS = 12;

function copyLink() {
	void navigator.clipboard.writeText(window.location.href).then(
		() => toast.success("Link copied"),
		() => toast.error("Couldn’t copy the link"),
	);
}

export function SearchPage({
	teamSlug,
	search,
	onSearchChange,
}: {
	teamSlug: string;
	search: SearchPageSearch;
	onSearchChange: (patch: Partial<SearchPageSearch>) => void;
}) {
	const q = search.q ?? "";
	const tab = search.tab ?? "all";
	const canEdit = useCanEdit();
	useDocumentTitle(q ? `“${q}”` : "Search");

	/* The field types freely and the URL (and so the names request) follows
	   on every key, replacing the history entry; the request a key replaces
	   is cancelled. Moments wait for a pause (useSearchResults). A new ?q=
	   from outside (⌘K's "Search all results") resets the field. */
	const [text, setText] = useState(q);
	const [urlQ, setUrlQ] = useState(q);
	if (urlQ !== q) {
		setUrlQ(q);
		if (text.trim() !== q) setText(q);
	}
	const changeRef = useRef(onSearchChange);
	changeRef.current = onSearchChange;
	useEffect(() => {
		const next = text.trim();
		if (next !== q) startTransition(() => changeRef.current({ q: next || undefined }));
	}, [text, q]);

	const { names, moments } = useSearchResults({ q, kind: search.kind, folderId: search.in });
	const momentHits = useMemo(() => {
		const hits = moments.isError ? [] : (moments.data?.data ?? []);
		/* `kind` narrows names on the server; the media index doesn't take it. */
		return search.kind ? hits.filter((hit) => !hit.video || hit.video.kind === search.kind) : hits;
	}, [moments.data, moments.isError, search.kind]);
	const rows = useMemo(
		() => groupResults(teamSlug, names.data?.data ?? [], momentHits),
		[teamSlug, names.data, momentHits],
	);
	const shown = useMemo(() => rowsForTab(rows, tab), [rows, tab]);
	/* The list renders at low priority: a key paints the field first, and a
	   newer key interrupts the list it was rendering. */
	const list = useDeferredValue(
		useMemo(
			() => ({ query: q, folders: shown.folders, videos: shown.videos, stale: names.isPlaceholderData }),
			[q, shown, names.isPlaceholderData],
		),
	);

	const scopeFolder = useFolder(search.in ?? null).data;
	const scopeName = scopeFolder?.folder.name;
	const treeFolders = useFolderOptions();
	const folderFields = useMemo(
		() => folderFilterFields(names.data?.data ?? [], momentHits, treeFolders, search.in),
		[names.data, momentHits, treeFolders, search.in],
	);
	const fields: FilterField[] = [
		...(search.kind
			? []
			: (["cut", "raw"] as const).map((kind) => ({ id: `kind:${kind}`, label: KIND_LABELS[kind] }))),
		...folderFields,
	];
	const scoped = search.kind !== undefined || search.in !== undefined;

	const [draft, setDraft] = useState<CollectionDraft | null>(null);
	const saveAsCollection = () => {
		const filter: SmartFilter = { q };
		const rules = [`Title contains “${q}”`];
		if (search.kind) {
			filter.kind = search.kind;
			rules.push(search.kind === "cut" ? "Cuts" : "Raw clips");
		}
		if (search.in) {
			filter.ancestor = search.in;
			rules.push(`In “${scopeName ?? "this folder"}” and below`);
		}
		setDraft({ kind: "smart", name: q, filter, rules });
	};

	useShortcuts([
		{ id: "search.rows", label: "Move between results", keys: ["ArrowDown", "J"], group: "Lists" },
		{ id: "search.chips", label: "Step into a result’s moments", keys: "ArrowRight", group: "Lists" },
		{ id: "search.open", label: "Open the result", keys: "Enter", group: "Lists" },
	]);

	const pending = q !== "" && names.isPending;
	const settled = q !== "" && !names.isPending && !names.isPlaceholderData && !names.isError;
	const total = rows.folders.length + rows.videos.length;

	let content: ReactNode;
	if (!q) {
		content = (
			<EmptyPanel
				icon={<MagnifyingGlassIcon />}
				title="Search everything"
				description={
					isStandalone()
						? "Folders, videos and comments."
						: "Folders, videos, comments, spoken words and moments in the picture."
				}
			/>
		);
	} else if (names.isError) {
		content = (
			<PageError error={names.error} retrying={names.isFetching} onRetry={() => void names.refetch()} />
		);
	} else if (pending) {
		content = <ResultsSkeleton rows={4} />;
	} else if (settled && total === 0 && !moments.isLoading) {
		content = (
			<EmptyPanel
				icon={<MagnifyingGlassIcon />}
				title={`Nothing matches “${q}”`}
				description={
					scoped
						? `Searched only ${[search.kind === "raw" ? "raw clips" : search.kind === "cut" ? "cuts" : null, search.in ? `in “${scopeName ?? "one folder"}”` : null].filter(Boolean).join(" ")}.`
						: "Try fewer words, or what someone would say or see in the shot."
				}
				action={
					scoped ? (
						<Button variant="secondary" onClick={() => onSearchChange({ kind: undefined, in: undefined })}>
							Search everywhere
						</Button>
					) : undefined
				}
			/>
		);
	} else if (shown.folders.length + shown.videos.length === 0 && !moments.isLoading) {
		content = (
			<EmptyPanel
				icon={<MagnifyingGlassIcon />}
				title={`No ${TAB_NOUNS[tab]} match “${q}”`}
				description={`${total} ${total === 1 ? "result matches" : "results match"} under All.`}
				action={
					<Button variant="secondary" onClick={() => onSearchChange({ tab: undefined })}>
						Show all results
					</Button>
				}
			/>
		);
	} else {
		content = (
			<ResultsList
				query={list.query}
				folders={list.folders}
				videos={list.videos}
				teamSlug={teamSlug}
				loadingMore={moments.isLoading && tab !== "comments" && tab !== "names"}
				stale={list.stale}
			/>
		);
	}

	return (
		<>
			<PageHeader
				title="Search"
				phoneBack={false}
				titleAccessory={
					<SearchField
						value={text}
						onChange={setText}
						autoFocus={!q}
						onArrowDown={() => document.querySelector<HTMLElement>("[data-result-row]")?.focus()}
						className="w-[clamp(16rem,40vw,36rem)] max-md:w-[calc(100vw-var(--spacing-page-gutter-phone)*2)]"
					/>
				}
				menu={[
					...(isStandalone()
						? []
						: [
								{
									label: "Save as smart collection…",
									icon: <StackIcon />,
									disabled: !q || !canEdit,
									onSelect: saveAsCollection,
								},
							]),
					{ label: "Copy link", icon: <LinkIcon />, onSelect: copyLink },
				]}
			/>
			{q ? (
				<PageToolbar
					label="Search results"
					start={
						<>
							<SegmentedControl<SearchTab>
								aria-label="Show"
								size="sm"
								value={tab}
								onValueChange={(next) => onSearchChange({ tab: next === "all" ? undefined : next })}
								options={SEARCH_TABS.filter((value) => !isStandalone() || value !== "visual").map(
									(value) => ({
										value,
										label: (
											<>
												{SEARCH_TAB_LABELS[value]}
												{settled ? (
													<span className="font-normal text-muted-foreground tabular-nums">
														{tabCount(rows, value)}
													</span>
												) : null}
											</>
										),
									}),
								)}
							/>
							<FilterBar
								fields={fields}
								onAddFilter={(id) => {
									const [key, value] = id.split(":");
									if (key === "kind") onSearchChange({ kind: value as VideoKind });
									if (key === "in") onSearchChange({ in: value });
								}}
							>
								{search.kind ? (
									<RemovableChip
										className="shrink-0"
										removeLabel={`Remove filter ${KIND_LABELS[search.kind]}`}
										onRemove={() => onSearchChange({ kind: undefined })}
									>
										{KIND_LABELS[search.kind]}
									</RemovableChip>
								) : null}
								{search.in ? (
									<RemovableChip
										className="shrink-0"
										icon={<FolderIcon />}
										removeLabel={`Remove filter in ${scopeName ?? "folder"}`}
										onRemove={() => onSearchChange({ in: undefined })}
									>
										In {scopeName ?? "…"}
									</RemovableChip>
								) : null}
							</FilterBar>
						</>
					}
				/>
			) : null}
			<PageBody width="fluid">{content}</PageBody>
			{draft ? (
				<CreateCollectionDialog teamSlug={teamSlug} draft={draft} onClose={() => setDraft(null)} />
			) : null}
		</>
	);
}

/* + Filter's folders: the folders the results sit in (nearest first),
   then the top two levels of the tree; never the one already applied. */
function folderFilterFields(
	names: readonly SearchHit[],
	moments: readonly SearchHit[],
	tree: readonly { id: string; label: string }[],
	current: string | undefined,
): FilterField[] {
	const seen = new Set<string>(current ? [current] : []);
	const fields: FilterField[] = [];
	const add = (id: string, label: string) => {
		if (seen.has(id)) return;
		seen.add(id);
		fields.push({ id: `in:${id}`, label: `In ${label}`, icon: <FolderIcon /> });
	};
	for (const hit of [...names, ...moments]) {
		if (fields.length >= PATH_FOLDERS) break;
		const last = hit.path.at(-1);
		if (last) add(last.id, hit.path.map((crumb) => crumb.name).join(" / "));
	}
	for (const folder of tree) add(folder.id, folder.label);
	return fields;
}

const ResultsList = memo(function ResultsList({
	query,
	folders,
	videos,
	teamSlug,
	loadingMore,
	stale,
}: {
	query: string;
	folders: readonly FolderResult[];
	videos: readonly VideoResult[];
	teamSlug: string;
	loadingMore: boolean;
	/* The last query's results, while this one loads. */
	stale: boolean;
}) {
	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		const target = event.target as HTMLElement;
		const rowLinks = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-result-row]")];
		const onChip = target.matches("[data-hit-chip]");
		const item = target.closest("li");
		const rowLink = onChip ? item?.querySelector<HTMLElement>("[data-result-row]") : target;
		const index = rowLink ? rowLinks.indexOf(rowLink) : -1;
		const move = (delta: number) => {
			event.preventDefault();
			const next = rowLinks[index + delta];
			if (next) next.focus();
			else if (delta < 0) document.querySelector<HTMLInputElement>("[data-slot=input-group-input]")?.focus();
		};
		switch (event.key) {
			case "ArrowDown":
			case "j":
				move(1);
				return;
			case "ArrowUp":
			case "k":
				move(-1);
				return;
			case "ArrowRight":
			case "ArrowLeft": {
				const chips = [...(item?.querySelectorAll<HTMLElement>("[data-hit-chip]") ?? [])];
				if (chips.length === 0) return;
				event.preventDefault();
				const at = onChip ? chips.indexOf(target) : -1;
				const next = event.key === "ArrowRight" ? chips[at + 1] : at <= 0 ? rowLink : chips[at - 1];
				next?.focus();
			}
		}
	};

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: the arrow keys move focus between the links inside; the links are the controls
		<div
			onKeyDown={onKeyDown}
			aria-busy={stale || undefined}
			/* Which query these rows answer (absent while the last query's stay up). */
			data-results-for={stale ? undefined : query}
			className={cn(
				"flex flex-col gap-8 transition-opacity duration-(--duration-fast) ease-out",
				stale && "opacity-60",
			)}
		>
			{folders.length > 0 ? (
				<ul aria-label="Folders" className="flex flex-col">
					{folders.map((folder) => (
						<li
							key={folder.id}
							className="relative -mx-2 flex h-10 min-w-0 items-center gap-3 rounded-lg px-2 transition-colors duration-(--duration-fast) ease-out hover:bg-state-hover has-[[data-result-row]:focus-visible]:outline-2 has-[[data-result-row]:focus-visible]:outline-focus-ring"
						>
							<FolderIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
							<Link
								to={folder.href}
								data-result-row
								className="min-w-0 shrink truncate text-regular text-foreground outline-none after:absolute after:inset-0 after:rounded-lg"
							>
								<Highlight text={folder.name} query={query} />
							</Link>
							{folder.path ? (
								<span className="min-w-0 flex-1 truncate text-mini text-muted-foreground">{folder.path}</span>
							) : null}
						</li>
					))}
				</ul>
			) : null}
			{videos.length > 0 ? (
				<ul aria-label="Videos" className="flex flex-col gap-2">
					{videos.map((row) => (
						<SearchResultRow
							key={row.id}
							title={row.title}
							path={row.path}
							href={row.hits[0]?.href ?? videoPath(teamSlug, row.id)}
							duration={row.video?.durationSeconds ?? null}
							hits={row.hits}
							query={query}
							thumbnail={
								row.thumbnailUrl ? (
									<img src={row.thumbnailUrl} alt="" loading="lazy" className="size-full object-cover" />
								) : (
									<MediaThumbnail video={{ id: row.id, status: row.video?.status ?? "ready" }} />
								)
							}
						/>
					))}
				</ul>
			) : null}
			{loadingMore ? <ResultsSkeleton rows={videos.length > 0 ? 1 : 3} /> : null}
		</div>
	);
});

/* Rows in their exact geometry: a 160×90 still, the title line, the strip
   and a chip line. */
function ResultsSkeleton({ rows }: { rows: number }) {
	return (
		<div aria-hidden className="flex flex-col gap-2">
			{Array.from({ length: rows }, (_, index) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: static placeholders
				<div key={index} className="flex gap-4 py-2 max-md:gap-3">
					<Skeleton className="aspect-video w-40 shrink-0 max-md:w-28" />
					<div className="flex min-w-0 flex-1 flex-col gap-3 py-1">
						<Skeleton className="h-3.5 w-1/3 rounded-sm" />
						<Skeleton className="h-1 w-full rounded-full" />
						<div className="flex gap-toolbar">
							<Skeleton className="h-7 w-40 rounded-md" />
							<Skeleton className="h-7 w-48 rounded-md max-md:hidden" />
						</div>
					</div>
				</div>
			))}
		</div>
	);
}
