// The team's selects: every named in–out range, newest first, narrowed by tag,
// folder, creator and colour (all in the URL). A row opens its video at the
// in-point; checks gather rows for bulk tag, colour, stringout and delete.
// Marking new selects happens on the video page (stream B, via
// lib/queries/selects.ts useCreateSelect).
import { Link, useNavigate } from "@tanstack/react-router";
import { type ReactNode, useMemo, useState } from "react";
import { toast } from "sonner";
import { pluralize } from "#/components/folders/format.ts";
import {
	CircleIcon,
	FolderIcon,
	LinkIcon,
	ListBulletsIcon,
	PencilSimpleIcon,
	PlayIcon,
	ScissorsIcon,
	TagIcon,
	TrashIcon,
	UserIcon,
} from "#/components/icons/icons.tsx";
import { ConfirmDialog } from "#/components/kit/confirm-dialog.tsx";
import { LoadMoreSentinel } from "#/components/kit/load-more-sentinel.tsx";
import { RemovableChip } from "#/components/kit/removable-chip.tsx";
import { EmptyPanel } from "#/components/molecules/empty-panel.tsx";
import { FilterBar, type FilterField } from "#/components/molecules/filter-bar.tsx";
import { FloatingActionBar } from "#/components/molecules/floating-action-bar.tsx";
import { useMediaSelection } from "#/components/molecules/media/media-selection.ts";
import { type MenuItem, MenuItems } from "#/components/molecules/menu-items.tsx";
import { PageBody } from "#/components/molecules/page-body.tsx";
import { PageHeader } from "#/components/molecules/page-header.tsx";
import { PageToolbar } from "#/components/molecules/page-toolbar.tsx";
import {
	RangeList,
	RangeRow,
	RangeRowSkeleton,
	SELECT_COLOR_LABEL,
	SelectColorDot,
} from "#/components/molecules/selects/stringout.tsx";
import {
	AddToStringoutDialog,
	EditSelectDialog,
	TagSelectsDialog,
} from "#/components/selects/select-dialogs.tsx";
import { stringoutsPath, teamPath } from "#/components/shell/paths.ts";
import { PageError } from "#/components/shell/route-states.tsx";
import { Button } from "#/components/ui/button.tsx";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "#/components/ui/dropdown-menu.tsx";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import { useRegisterCommands } from "#/lib/commands.ts";
import { useFolders } from "#/lib/queries/folders.ts";
import {
	type SelectFilters,
	toastBulkOutcome,
	useDeleteSelects,
	useSelects,
	useUpdateSelects,
} from "#/lib/queries/selects.ts";
import { useMembers } from "#/lib/queries/team.ts";
import { useCanEdit, useWhoAmI } from "#/lib/queries/whoami.ts";
import { formatShortcut, useShortcuts } from "#/lib/shortcuts.ts";
import { useDocumentTitle } from "#/lib/use-document-title.ts";
import { useMobileViewport } from "#/lib/use-mobile-viewport.ts";
import {
	SELECT_COLORS,
	type Select,
	type SelectColor,
	type SelectExpanded,
} from "#shared/schemas/selects.ts";

/** The video at a select's in-point. */
export function selectHref(teamSlug: string, select: Pick<Select, "videoId" | "start">) {
	return `${teamPath(teamSlug)}/v/${encodeURIComponent(select.videoId)}?t=${Math.round(select.start * 1000) / 1000}`;
}

function copyLink(path: string) {
	void navigator.clipboard.writeText(new URL(path, window.location.origin).toString()).then(
		() => toast.success("Link copied"),
		() => toast.error("Couldn’t copy the link"),
	);
}

/* ---- Filters ----------------------------------------------------------- */

type FilterKey = "tag" | "folder" | "createdBy" | "color";
type Option = { key: FilterKey; value: string; label: string; icon: ReactNode };

const optionId = (option: Pick<Option, "key" | "value">) => `${option.key}:${option.value}`;

/** The applied filters as chips: tags are a comma list (any of them), the rest one value each. */
function appliedFilters(filters: SelectFilters, label: (key: FilterKey, value: string) => string): Option[] {
	const applied: Option[] = [];
	for (const tag of (filters.tag ?? "").split(",").filter(Boolean)) {
		applied.push({ key: "tag", value: tag, label: label("tag", tag), icon: <TagIcon /> });
	}
	if (filters.folder)
		applied.push({
			key: "folder",
			value: filters.folder,
			label: label("folder", filters.folder),
			icon: <FolderIcon />,
		});
	if (filters.createdBy)
		applied.push({
			key: "createdBy",
			value: filters.createdBy,
			label: label("createdBy", filters.createdBy),
			icon: <UserIcon />,
		});
	if (filters.color)
		applied.push({
			key: "color",
			value: filters.color,
			label: label("color", filters.color),
			icon: <SelectColorDot color={filters.color} />,
		});
	return applied;
}

function withFilter(filters: SelectFilters, option: Pick<Option, "key" | "value">): SelectFilters {
	if (option.key === "tag") {
		const tags = (filters.tag ?? "").split(",").filter(Boolean);
		return { ...filters, tag: [...tags.filter((tag) => tag !== option.value), option.value].join(",") };
	}
	return { ...filters, [option.key]: option.value };
}

function withoutFilter(filters: SelectFilters, option: Pick<Option, "key" | "value">): SelectFilters {
	if (option.key === "tag") {
		const tags = (filters.tag ?? "").split(",").filter((tag) => tag && tag !== option.value);
		return { ...filters, tag: tags.length > 0 ? tags.join(",") : undefined };
	}
	return { ...filters, [option.key]: undefined };
}

/* ---- Page -------------------------------------------------------------- */

export function SelectsPage({
	teamSlug,
	filters,
	onFiltersChange,
}: {
	teamSlug: string;
	filters: SelectFilters;
	onFiltersChange: (next: SelectFilters) => void;
}) {
	useDocumentTitle("Selects");
	const navigate = useNavigate();
	const canEdit = useCanEdit();
	const isPhone = useMobileViewport();
	const me = useWhoAmI().data?.user;
	const query = useSelects(filters);
	/* The unfiltered first page feeds the + Filter menu, so narrowing the
	   list doesn't empty the menu. */
	const everything = useSelects({});
	const members = useMembers().data?.data ?? [];
	const topFolders = useFolders(null).data?.data ?? [];

	const selects = useMemo(() => query.data?.pages.flatMap((page) => page.data) ?? [], [query.data]);
	const orderedIds = useMemo(() => selects.map((select) => select.id), [selects]);
	const selection = useMediaSelection(orderedIds, JSON.stringify(filters));
	const selected = selects.filter((select) => selection.selectedIds.has(select.id));
	const selecting = selected.length > 0;

	const [editing, setEditing] = useState<Select | null>(null);
	const [tagging, setTagging] = useState<Select[] | null>(null);
	const [stringingOut, setStringingOut] = useState<Select[] | null>(null);
	const [deleting, setDeleting] = useState<Select[] | null>(null);
	const updateMany = useUpdateSelects();
	const deleteMany = useDeleteSelects();

	/* Every name a filter value can show as. */
	const folderNames = useMemo(() => {
		const names = new Map<string, string>();
		for (const folder of topFolders) names.set(folder.id, folder.name);
		for (const select of [...(everything.data?.pages[0]?.data ?? []), ...selects]) {
			for (const crumb of select.folder?.path ?? []) names.set(crumb.id, crumb.name);
		}
		return names;
	}, [everything.data, selects, topFolders]);
	const label = (key: FilterKey, value: string) => {
		switch (key) {
			case "tag":
				return `Tag: ${value}`;
			case "folder":
				return `In ${folderNames.get(value) ?? "a folder"}`;
			case "createdBy":
				return value === "me" || value === me?.id
					? "Marked by me"
					: `Marked by ${members.find((member) => member.id === value)?.name || "someone"}`;
			case "color":
				return `Colour: ${SELECT_COLOR_LABEL[value as SelectColor] ?? value}`;
		}
	};

	const applied = appliedFilters(filters, label);
	const fieldOptions = useMemo(() => {
		const options: Option[] = [];
		const tags = new Set<string>();
		for (const select of [...(everything.data?.pages[0]?.data ?? []), ...selects]) {
			for (const tag of select.tags) tags.add(tag);
		}
		for (const tag of [...tags].sort((a, b) => a.localeCompare(b))) {
			options.push({ key: "tag", value: tag, label: `Tag: ${tag}`, icon: <TagIcon /> });
		}
		for (const [id, name] of folderNames) {
			options.push({ key: "folder", value: id, label: `In ${name}`, icon: <FolderIcon /> });
		}
		options.push({ key: "createdBy", value: "me", label: "Marked by me", icon: <UserIcon /> });
		for (const member of members) {
			if (member.id === me?.id) continue;
			options.push({
				key: "createdBy",
				value: member.id,
				label: `Marked by ${member.name || member.email}`,
				icon: <UserIcon />,
			});
		}
		for (const color of SELECT_COLORS) {
			options.push({
				key: "color",
				value: color,
				label: `Colour: ${SELECT_COLOR_LABEL[color]}`,
				icon: <SelectColorDot color={color} />,
			});
		}
		return options;
	}, [everything.data, selects, folderNames, members, me?.id]);
	const taken = new Set(applied.map(optionId));
	const fields: FilterField[] = fieldOptions
		.filter((option) => !taken.has(optionId(option)))
		.map((option) => ({ id: optionId(option), label: option.label, icon: option.icon }));

	const setColor = (list: readonly Select[], color: SelectColor | null) => {
		updateMany.mutate(
			{ selects: list, patchFor: () => ({ color }) },
			{
				onSuccess: (outcome) => toastBulkOutcome("recolour", outcome),
				onError: (error) => toast.error("Couldn’t change the colour", { description: String(error) }),
			},
		);
	};
	const addTags = (list: readonly Select[], tags: string[]) => {
		updateMany.mutate(
			{
				selects: list,
				patchFor: (select) => {
					const have = new Set(select.tags.map((tag) => tag.toLowerCase()));
					return { tags: [...select.tags, ...tags.filter((tag) => !have.has(tag.toLowerCase()))] };
				},
			},
			{
				onSuccess: (outcome) => {
					setTagging(null);
					toastBulkOutcome("tag", outcome);
				},
			},
		);
	};

	useShortcuts([
		{
			id: "selects.all",
			label: "Select all",
			keys: "Mod+A",
			group: "Lists",
			enabled: canEdit && selects.length > 0,
			run: (event) => {
				event.preventDefault();
				selection.selectAll();
			},
		},
		{
			id: "selects.tag",
			label: "Tag selection",
			keys: "T",
			group: "Lists",
			enabled: canEdit && selecting,
			run: () => setTagging(selected),
		},
		{
			id: "selects.stringout",
			label: "Add selection to a stringout",
			keys: "S",
			group: "Lists",
			enabled: canEdit && selecting,
			run: () => setStringingOut(selected),
		},
		{
			id: "selects.delete",
			label: "Delete selection",
			keys: ["Backspace", "Delete"],
			group: "Lists",
			enabled: canEdit && selecting,
			run: () => setDeleting(selected),
		},
	]);

	useRegisterCommands("Selects", [
		{
			id: "selects.stringouts",
			label: "Go to stringouts",
			icon: <ListBulletsIcon />,
			run: () => void navigate({ to: stringoutsPath(teamSlug) }),
		},
		{
			id: "selects.clear-filters",
			label: "Clear filters",
			disabled: applied.length === 0,
			run: () => onFiltersChange({}),
		},
	]);

	const rowMenu = (select: SelectExpanded): MenuItem[] => {
		const open: MenuItem = {
			label: "Open at the in point",
			icon: <PlayIcon />,
			to: selectHref(teamSlug, select),
		};
		const link: MenuItem = {
			label: "Copy link",
			icon: <LinkIcon />,
			onSelect: () => copyLink(selectHref(teamSlug, select)),
		};
		if (!canEdit) return [open, link];
		return [
			open,
			{ label: "Edit…", icon: <PencilSimpleIcon />, onSelect: () => setEditing(select) },
			{ label: "Add to stringout…", icon: <ListBulletsIcon />, onSelect: () => setStringingOut([select]) },
			link,
			{ kind: "separator" },
			{ label: "Delete", icon: <TrashIcon />, tone: "destructive", onSelect: () => setDeleting([select]) },
		];
	};

	let content: ReactNode;
	if (query.isPending) {
		content = <RangeRowSkeleton rows={8} />;
	} else if (query.error) {
		content = (
			<PageError error={query.error} retrying={query.isFetching} onRetry={() => void query.refetch()} />
		);
	} else if (selects.length === 0 && applied.length === 0) {
		content = (
			<EmptyPanel
				icon={<ScissorsIcon />}
				title="No selects yet"
				description="Mark an in and out point on any video and save it as a select. Every select lands here."
			/>
		);
	} else if (selects.length === 0) {
		content = (
			<p className="flex flex-wrap items-center gap-x-1.5 text-regular text-muted-foreground">
				No selects match these filters
				<span aria-hidden>·</span>
				<Button variant="link" size="inline" onClick={() => onFiltersChange({})}>
					Clear filters
				</Button>
			</p>
		);
	} else {
		content = (
			<RangeList
				label="Selects"
				onToggle={canEdit ? (id) => selection.toggle(id, false) : undefined}
				onExtend={canEdit ? (to, from) => selection.extendTo(to, from) : undefined}
				className="-mx-3 max-md:mx-0"
			>
				{selects.map((select) => (
					<RangeRow
						key={select.id}
						range={select}
						clipTitle={select.video?.title ?? null}
						href={selectHref(teamSlug, select)}
						selectable={canEdit}
						selected={selection.selectedIds.has(select.id)}
						selecting={selecting}
						onSelect={(id, extend) => selection.toggle(id, extend)}
						menu={<MenuItems items={rowMenu(select)} />}
					/>
				))}
				{query.hasNextPage && !query.isFetchingNextPage ? (
					<LoadMoreSentinel onReach={() => void query.fetchNextPage()} />
				) : null}
				{query.isFetchingNextPage ? <RangeRowSkeleton rows={2} /> : null}
			</RangeList>
		);
	}

	const deleteCount = deleting?.length ?? 0;

	return (
		<>
			<PageHeader
				title="Selects"
				phoneBack={false}
				actions={
					<KeyTooltip label="Stringouts" side="bottom">
						{isPhone ? (
							<Button
								variant="ghost"
								size="icon-lg"
								aria-label="Stringouts"
								render={<Link to={stringoutsPath(teamSlug)} />}
							>
								<ListBulletsIcon />
							</Button>
						) : (
							<Button variant="secondary" size="sm" render={<Link to={stringoutsPath(teamSlug)} />}>
								<ListBulletsIcon />
								Stringouts
							</Button>
						)}
					</KeyTooltip>
				}
			/>
			<PageToolbar
				label="Filters"
				start={
					<FilterBar
						fields={fields}
						onAddFilter={(id) => {
							const option = fieldOptions.find((entry) => optionId(entry) === id);
							if (option) onFiltersChange(withFilter(filters, option));
						}}
					>
						{applied.map((option) => (
							<RemovableChip
								key={optionId(option)}
								className="shrink-0"
								icon={option.key === "color" ? undefined : option.icon}
								removeLabel={`Remove filter ${option.label}`}
								onRemove={() => onFiltersChange(withoutFilter(filters, option))}
							>
								{option.key === "color" ? (
									<span className="flex items-center gap-1.5">
										{option.icon}
										{option.label}
									</span>
								) : (
									option.label
								)}
							</RemovableChip>
						))}
					</FilterBar>
				}
				end={
					selects.length > 0 ? (
						<span className="text-mini text-muted-foreground tabular-nums max-md:hidden">
							{query.hasNextPage ? `${selects.length}+` : selects.length}{" "}
							{selects.length === 1 ? "select" : "selects"}
						</span>
					) : null
				}
			/>
			<PageBody width="fluid">
				{content}
				<FloatingActionBar
					count={selected.length}
					onClear={selection.clear}
					actions={
						<>
							<KeyTooltip label="Tag" shortcut={formatShortcut("T")}>
								<Button variant="ghost" size="sm" onClick={() => setTagging(selected)}>
									<TagIcon />
									Tag
								</Button>
							</KeyTooltip>
							<DropdownMenu>
								<DropdownMenuTrigger render={<Button variant="ghost" size="sm" />}>
									<CircleIcon />
									Colour
								</DropdownMenuTrigger>
								<DropdownMenuContent side="top" align="start" className="min-w-40">
									{SELECT_COLORS.map((color) => (
										<DropdownMenuItem key={color} onClick={() => setColor(selected, color)}>
											<SelectColorDot color={color} />
											{SELECT_COLOR_LABEL[color]}
										</DropdownMenuItem>
									))}
									<DropdownMenuItem onClick={() => setColor(selected, null)}>
										<SelectColorDot color={null} />
										No colour
									</DropdownMenuItem>
								</DropdownMenuContent>
							</DropdownMenu>
							<KeyTooltip label="Add to stringout" shortcut={formatShortcut("S")}>
								<Button variant="ghost" size="sm" onClick={() => setStringingOut(selected)}>
									<ListBulletsIcon />
									Stringout
								</Button>
							</KeyTooltip>
							<Button variant="destructive" size="sm" onClick={() => setDeleting(selected)}>
								<TrashIcon />
								Delete
							</Button>
						</>
					}
				/>
			</PageBody>

			{editing ? <EditSelectDialog select={editing} onClose={() => setEditing(null)} /> : null}
			{tagging ? (
				<TagSelectsDialog
					count={tagging.length}
					pending={updateMany.isPending}
					onClose={() => setTagging(null)}
					onConfirm={(tags) => addTags(tagging, tags)}
				/>
			) : null}
			{stringingOut ? (
				<AddToStringoutDialog
					selectIds={stringingOut.map((select) => select.id)}
					onClose={() => setStringingOut(null)}
					onAdded={() => selection.clear()}
				/>
			) : null}
			<ConfirmDialog
				open={deleting !== null}
				onOpenChange={(open) => {
					if (!open) setDeleting(null);
				}}
				title={
					deleteCount === 1 ? `Delete “${deleting?.[0]?.name ?? ""}”?` : `Delete ${deleteCount} selects?`
				}
				description="They leave every stringout that uses them. The videos stay."
				confirmLabel={deleteCount === 1 ? "Delete select" : `Delete ${pluralize(deleteCount, "select")}`}
				tone="destructive"
				pending={deleteMany.isPending}
				onConfirm={() => {
					const list = deleting ?? [];
					deleteMany.mutate(list, {
						onSuccess: (outcome) => toastBulkOutcome("delete", outcome),
						onSettled: () => setDeleting(null),
					});
					selection.clear();
				}}
			/>
		</>
	);
}
