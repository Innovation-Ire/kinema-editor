// A collection's page: a folder's composition (header, toolbar, the media grid
// or list) over a saved group of videos.
//
// - Manual: the videos in the order they were added. Select to remove
//   (or add to another collection); a card's ⋯ moves it up, down or to the
//   top, as do ⌥↑ and ⌥↓ on the one selected video.
// - Smart: the rules are chips in the toolbar, editable in place with
//   + Filter. Edits preview at once (the rules are a GET /videos query, so
//   the page runs it) and keep until Save; Revert drops them. Viewers see
//   the chips read-only.
import { queryOptions, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { type ReactNode, useMemo, useState } from "react";
import { toast } from "sonner";
import { pluralize, videoFileName } from "#/components/folders/format.ts";
import { FOLDER_SORTS, sortVideos } from "#/components/folders/sort.ts";
import {
	ArrowDownIcon,
	ArrowLineUpIcon,
	ArrowUpIcon,
	FolderIcon,
	LinkIcon,
	MinusCircleIcon,
	StackIcon,
	TrashIcon,
} from "#/components/icons/icons.tsx";
import { RemovableChip } from "#/components/kit/removable-chip.tsx";
import { KitTag } from "#/components/kit/section-header.tsx";
import { EmptyPanel } from "#/components/molecules/empty-panel.tsx";
import { FilterBar } from "#/components/molecules/filter-bar.tsx";
import { FloatingActionBar } from "#/components/molecules/floating-action-bar.tsx";
import { MediaCard } from "#/components/molecules/media/media-card.tsx";
import { MediaGrid, MediaGridSkeleton } from "#/components/molecules/media/media-grid.tsx";
import { useMediaSelection } from "#/components/molecules/media/media-selection.ts";
import { type MediaColumn, MediaTable } from "#/components/molecules/media/media-table.tsx";
import { type MenuItem, MenuItems } from "#/components/molecules/menu-items.tsx";
import { PageBody } from "#/components/molecules/page-body.tsx";
import { PageHeader } from "#/components/molecules/page-header.tsx";
import { PageToolbar } from "#/components/molecules/page-toolbar.tsx";
import {
	type SortKey,
	SortMenu,
	useViewPreference,
	type ViewMode,
	ViewToggle,
} from "#/components/molecules/view-controls.tsx";
import { teamPath, videoPath } from "#/components/shell/paths.ts";
import { PageError } from "#/components/shell/route-states.tsx";
import { Button } from "#/components/ui/button.tsx";
import { MetadataInput, useMetadataFields } from "#/components/video/metadata.tsx";
import { fetchAll, queryString } from "#/lib/api.ts";
import { toastApiError } from "#/lib/api-errors.ts";
import {
	useCollection,
	useCollectionMembers,
	useCollectionVideos,
	useReorderCollection,
	useUpdateCollection,
} from "#/lib/queries/collections.ts";
import { useFolder } from "#/lib/queries/folders.ts";
import { useCanEdit } from "#/lib/queries/whoami.ts";
import { useShortcuts } from "#/lib/shortcuts.ts";
import { useDocumentTitle } from "#/lib/use-document-title.ts";
import { useMobileViewport } from "#/lib/use-mobile-viewport.ts";
import type { Video } from "#shared/contract.ts";
import type { Collection, SmartFilter } from "#shared/schemas/selects.ts";
import { AddToCollectionMenu, collectionPath, DeleteCollectionDialog } from "./collection-dialogs.tsx";
import { useFolderOptions } from "./folder-options.ts";
import { ruleChips, ruleOptions, sameFilter, withoutRule } from "./smart-filter.ts";

const COLUMNS: readonly MediaColumn[] = ["length", "version", "uploader", "status", "uploaded"];

const name = (video: Video) => (video.kind === "raw" ? videoFileName(video) : video.title);

function copyLink(path: string) {
	void navigator.clipboard.writeText(new URL(path, window.location.origin).toString()).then(
		() => toast.success("Link copied"),
		() => toast.error("Couldn’t copy the link"),
	);
}

/* A smart filter's videos, for the unsaved rules' preview. */
function previewQueryOptions(filter: SmartFilter) {
	return queryOptions({
		queryKey: ["collections", "preview", filter] as const,
		queryFn: ({ signal }) => fetchAll<Video>(`/api/videos${queryString(filter)}`, { signal }),
		staleTime: 15_000,
	});
}

export function CollectionPage({ teamSlug, collectionId }: { teamSlug: string; collectionId: string }) {
	const collection = useCollection(collectionId);
	useDocumentTitle(collection.data?.name ?? "Collection");
	if (collection.isError) {
		return (
			<>
				<PageHeader title="Collection" />
				<PageBody width="fluid">
					<PageError
						error={collection.error}
						retrying={collection.isFetching}
						onRetry={() => void collection.refetch()}
					/>
				</PageBody>
			</>
		);
	}
	if (!collection.data) {
		return (
			<>
				<PageHeader title="" />
				<PageBody width="fluid">
					<MediaGridSkeleton cards={8} />
				</PageBody>
			</>
		);
	}
	return <CollectionView key={collection.data.id} teamSlug={teamSlug} collection={collection.data} />;
}

function CollectionView({ teamSlug, collection }: { teamSlug: string; collection: Collection }) {
	const navigate = useNavigate();
	const canEdit = useCanEdit();
	const isPhone = useMobileViewport();
	const smart = collection.kind === "smart";
	const update = useUpdateCollection();
	const members = useCollectionMembers();
	const reorder = useReorderCollection();
	const folders = useFolderOptions();

	const [view, setView] = useViewPreference<ViewMode>("collection.view", "grid", ["grid", "list"]);
	const [sort, setSort] = useViewPreference<SortKey>("collection.sort", "newest", FOLDER_SORTS);
	const [deleting, setDeleting] = useState(false);

	/* Smart: unsaved rules, previewed until Save or Revert. */
	const savedFilter = collection.filter ?? {};
	const [draft, setDraft] = useState<SmartFilter | null>(null);
	const filter = draft ?? savedFilter;
	const dirty = draft !== null && !sameFilter(draft, savedFilter);

	const stored = useCollectionVideos(collection.id);
	const preview = useQuery({ ...previewQueryOptions(filter), enabled: smart && dirty });
	const source = smart && dirty ? preview : stored;

	const videos = useMemo(() => {
		const list = source.data ?? [];
		return smart ? sortVideos(list, sort, name) : list;
	}, [source.data, smart, sort]);
	const orderedIds = useMemo(() => videos.map((video) => video.id), [videos]);
	const selection = useMediaSelection(orderedIds, collection.id);
	const selected = videos.filter((video) => selection.selectedIds.has(video.id));
	const selecting = selected.length > 0;
	const editable = canEdit && !smart;

	/* The rule's folder may sit deeper than the + Filter menu's two levels. */
	const ruleFolderId = filter.ancestor ?? filter.folder;
	const ruleFolder = useFolder(typeof ruleFolderId === "string" ? ruleFolderId : null).data?.folder;
	const folderName = (id: string) =>
		ruleFolder?.id === id ? ruleFolder.name : folders.find((folder) => folder.id === id)?.label;
	const fields = useMetadataFields(smart).data?.data ?? [];
	const field = fields.find((entry) => entry.id === filter.field);
	const { field: fieldId, value: fieldValue, ...other } = filter;
	const chips = ruleChips(other, folderName);
	const options = ruleOptions(filter, folders);
	for (const entry of fields) {
		options.push({
			id: `metadata-${entry.id}`,
			label: `Metadata · ${entry.name}`,
			apply: () => ({ ...other, field: entry.id }),
		});
	}

	const save = () => {
		if (!draft) return;
		update.mutate(
			{ collection, patch: { filter: draft } },
			{
				onSuccess: () => {
					setDraft(null);
					toast.success("Rules saved");
				},
				onError: (error) => toastApiError("Couldn’t save the rules", error),
			},
		);
	};

	const remove = (ids: string[]) =>
		members.mutate(
			{ collectionId: collection.id, remove: ids },
			{
				onSuccess: () => {
					selection.clear();
					toast.success(`Removed ${pluralize(ids.length, "video")} from “${collection.name}”`, {
						action: {
							label: "Undo",
							onClick: () =>
								members.mutate(
									{ collectionId: collection.id, add: ids },
									{ onError: (error) => toastApiError("Couldn’t undo", error) },
								),
						},
					});
				},
				onError: (error) => toastApiError("Couldn’t remove from the collection", error),
			},
		);

	const moveTo = (id: string, index: number) => {
		const from = orderedIds;
		const at = from.indexOf(id);
		const target = Math.min(Math.max(index, 0), from.length - 1);
		if (at === -1 || at === target) return;
		const to = [...from];
		to.splice(at, 1);
		to.splice(target, 0, id);
		reorder.mutate(
			{ collectionId: collection.id, from: [...from], to },
			{ onError: (error) => toastApiError("Couldn’t reorder the collection", error) },
		);
	};

	const single = selected.length === 1 ? selected[0] : undefined;
	useShortcuts([
		{
			id: "collection.move-up",
			label: "Move the video up",
			keys: "Alt+ArrowUp",
			group: "Page",
			enabled: editable && single !== undefined,
			run: () => single && moveTo(single.id, orderedIds.indexOf(single.id) - 1),
		},
		{
			id: "collection.move-down",
			label: "Move the video down",
			keys: "Alt+ArrowDown",
			group: "Page",
			enabled: editable && single !== undefined,
			run: () => single && moveTo(single.id, orderedIds.indexOf(single.id) + 1),
		},
	]);

	const menuFor = (video: Video): ReactNode => {
		const index = orderedIds.indexOf(video.id);
		const items: MenuItem[] = [
			{ label: "Copy link", icon: <LinkIcon />, onSelect: () => copyLink(videoPath(teamSlug, video.id)) },
		];
		if (editable) {
			items.unshift(
				{
					label: "Move to top",
					icon: <ArrowLineUpIcon />,
					disabled: index <= 0,
					onSelect: () => moveTo(video.id, 0),
				},
				{
					label: "Move up",
					icon: <ArrowUpIcon />,
					shortcut: "Alt+ArrowUp",
					disabled: index <= 0,
					onSelect: () => moveTo(video.id, index - 1),
				},
				{
					label: "Move down",
					icon: <ArrowDownIcon />,
					shortcut: "Alt+ArrowDown",
					disabled: index >= orderedIds.length - 1,
					onSelect: () => moveTo(video.id, index + 1),
				},
				{ kind: "separator" },
			);
			items.push(
				{ kind: "separator" },
				{
					label: "Remove from collection",
					icon: <MinusCircleIcon />,
					tone: "destructive",
					onSelect: () => remove([video.id]),
				},
			);
		}
		return <MenuItems items={items} />;
	};

	const hidden = collection.hiddenVideoCount ?? 0;
	/* Like an empty folder: no toolbar over nothing. */
	const emptyManual = !smart && source.data !== undefined && videos.length === 0;
	let content: ReactNode;
	if (source.isError) {
		content = (
			<PageError error={source.error} retrying={source.isFetching} onRetry={() => void source.refetch()} />
		);
	} else if (source.isPending) {
		content = <MediaGridSkeleton cards={8} />;
	} else if (videos.length === 0) {
		content = smart ? (
			<EmptyPanel
				icon={<StackIcon />}
				title="No videos match these rules"
				description={
					dirty
						? "Revert to the saved rules, or change them."
						: "New videos that match show up here by themselves."
				}
				action={
					dirty ? (
						<Button variant="secondary" onClick={() => setDraft(null)}>
							Revert
						</Button>
					) : undefined
				}
			/>
		) : (
			<EmptyPanel
				icon={<StackIcon />}
				title="Nothing in this collection yet"
				description={
					hidden > 0
						? `${pluralize(hidden, "video")} in it ${hidden === 1 ? "is" : "are"} in folders you can’t see.`
						: "Select videos in a folder, then choose Add to collection."
				}
				action={
					<Button variant="secondary" onClick={() => void navigate({ to: teamPath(teamSlug) })}>
						<FolderIcon />
						Go to Home
					</Button>
				}
			/>
		);
	} else if (view === "list") {
		content = (
			<MediaTable
				label={collection.name}
				columns={COLUMNS}
				videos={videos}
				hrefFor={(video) => videoPath(teamSlug, video.id)}
				menuFor={menuFor}
				selectable={editable}
				selectedIds={selection.selectedIds}
				onSelect={selection.toggle}
				onSelectAll={selected.length === videos.length ? selection.clear : selection.selectAll}
				onExtend={editable ? (to, from) => selection.extendTo(to, from) : undefined}
				sort={smart ? sort : undefined}
				onSortChange={smart ? setSort : undefined}
			/>
		);
	} else {
		content = (
			<MediaGrid
				label={collection.name}
				onToggle={editable ? (id) => selection.toggle(id, false) : undefined}
				onExtend={editable ? (to, from) => selection.extendTo(to, from) : undefined}
			>
				{videos.map((video) => (
					<MediaCard
						key={video.id}
						video={video}
						href={videoPath(teamSlug, video.id)}
						selectable={editable}
						selected={selection.selectedIds.has(video.id)}
						selecting={selecting}
						onSelectChange={(_next, range) => selection.toggle(video.id, range)}
						menu={menuFor(video)}
					/>
				))}
			</MediaGrid>
		);
	}

	const count = source.data ? pluralize(videos.length, "video") : null;
	return (
		<>
			<PageHeader
				title={collection.name}
				/* Not on phones, where it would take a row of its own. */
				titleAccessory={isPhone ? undefined : <KitTag>{smart ? "Smart" : "Manual"}</KitTag>}
				renameLabel="Collection name"
				onRename={
					canEdit
						? (next) =>
								update.mutateAsync({ collection, patch: { name: next } }).then(
									() => undefined,
									(error: unknown) => {
										toastApiError(`Couldn’t rename “${collection.name}”`, error);
										throw error;
									},
								)
						: undefined
				}
				menuLabel="More for this collection"
				menu={[
					...(canEdit ? (["rename"] as const) : []),
					{
						label: "Copy link",
						icon: <LinkIcon />,
						onSelect: () => copyLink(collectionPath(teamSlug, collection.id)),
					},
					...(canEdit
						? ([
								{ kind: "separator" },
								{
									label: "Delete collection…",
									icon: <TrashIcon />,
									tone: "destructive",
									onSelect: () => setDeleting(true),
								},
							] as const)
						: []),
				]}
			/>
			{emptyManual ? null : (
				<PageToolbar
					label="Collection view"
					start={
						smart ? (
							canEdit ? (
								<FilterBar
									fields={options.map((option) => ({
										id: option.id,
										label: option.label,
									}))}
									onAddFilter={(id) => {
										const option = options.find((entry) => entry.id === id);
										if (option) setDraft(option.apply(filter));
									}}
								>
									{fieldId ? (
										<div className="flex shrink-0 items-center gap-2">
											<RemovableChip removeLabel="Remove metadata rule" onRemove={() => setDraft(other)}>
												{field?.name ?? "Metadata"}
											</RemovableChip>
											{field ? (
												<div className="w-40">
													<MetadataInput
														field={field}
														value={String(fieldValue ?? "")}
														empty="Any value"
														onChange={(value) =>
															setDraft({ ...other, field: field.id, ...(value ? { value } : {}) })
														}
													/>
												</div>
											) : null}
										</div>
									) : null}
									{chips.map((chip) => (
										<RemovableChip
											key={chip.id}
											className="shrink-0"
											removeLabel={`Remove rule ${chip.label}`}
											onRemove={() => setDraft(withoutRule(filter, chip))}
										>
											{chip.label}
										</RemovableChip>
									))}
								</FilterBar>
							) : (
								<ul aria-label="Rules" className="flex min-w-0 flex-wrap items-center gap-toolbar">
									{field ? (
										<li>
											{field.name} ·{" "}
											{fieldValue ? <MetadataInput field={field} value={String(fieldValue)} /> : "Any value"}
										</li>
									) : null}
									{chips.map((chip) => (
										<li
											key={chip.id}
											className="flex h-7 shrink-0 items-center rounded-md bg-control px-2.5 text-mini text-foreground"
										>
											{chip.label}
										</li>
									))}
								</ul>
							)
						) : count ? (
							<span className="text-small text-muted-foreground tabular-nums">{count}</span>
						) : null
					}
					end={
						<>
							{dirty ? (
								<>
									<Button
										variant="ghost"
										size="xs"
										onClick={() => setDraft(null)}
										disabled={update.isPending}
									>
										Revert
									</Button>
									<Button variant="secondary" size="xs" onClick={save} disabled={update.isPending}>
										Save rules
									</Button>
								</>
							) : null}
							{smart ? <SortMenu value={sort} onChange={setSort} options={FOLDER_SORTS} /> : null}
							<ViewToggle value={view} onChange={setView} />
						</>
					}
				/>
			)}
			<PageBody width="fluid">
				{content}
				<FloatingActionBar
					count={selected.length}
					onClear={selection.clear}
					actions={
						<>
							<AddToCollectionMenu
								teamSlug={teamSlug}
								videoIds={selected.map((video) => video.id)}
								excludeId={collection.id}
								onAdded={selection.clear}
							/>
							<Button
								variant="destructive"
								size="sm"
								onClick={() => remove(selected.map((video) => video.id))}
							>
								<MinusCircleIcon />
								Remove
							</Button>
						</>
					}
				/>
			</PageBody>
			{deleting ? (
				<DeleteCollectionDialog
					collection={collection}
					onClose={() => setDeleting(false)}
					onDeleted={() => void navigate({ to: teamPath(teamSlug) })}
				/>
			) : null}
		</>
	);
}
