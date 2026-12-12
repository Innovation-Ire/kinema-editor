// One stringout: the play-through on top (the video page's player, timeline
// and control bar on one clock across the ranges), the stringout's notes,
// then its ranges in order. Rows reorder by drag or ⌥↑/⌥↓ and leave with ⌫; every change
// to the order is a PUT of the whole list with the etag (If-Match), so two
// people reordering at once can't silently undo each other.
import { Link, useNavigate } from "@tanstack/react-router";
import { type ReactNode, useCallback, useState } from "react";
import { toast } from "sonner";
import { pluralize } from "#/components/folders/format.ts";
import {
	ArrowDownIcon,
	ArrowUpIcon,
	DownloadIcon,
	LinkIcon,
	ListBulletsIcon,
	NotePencilIcon,
	PlayIcon,
	PlusIcon,
	TrashIcon,
	WarningCircleIcon,
} from "#/components/icons/icons.tsx";
import { CardBanner } from "#/components/kit/card-list.tsx";
import { ConfirmDialog } from "#/components/kit/confirm-dialog.tsx";
import { SheetDialog, SheetDialogField } from "#/components/kit/sheet-dialog.tsx";
import { EmptyPanel } from "#/components/molecules/empty-panel.tsx";
import { type MenuItem, MenuItems } from "#/components/molecules/menu-items.tsx";
import { PageBody } from "#/components/molecules/page-body.tsx";
import { PageHeader } from "#/components/molecules/page-header.tsx";
import {
	formatRangeLength,
	RangeList,
	RangeRow,
	RangeRowSkeleton,
} from "#/components/molecules/selects/stringout.tsx";
import { selectHref } from "#/components/selects/selects-page.tsx";
import { selectsPath, stringoutsPath } from "#/components/shell/paths.ts";
import { PageError, PageState } from "#/components/shell/route-states.tsx";
import { AddSelectsDialog } from "#/components/stringouts/add-selects-dialog.tsx";
import { StringoutPlayer } from "#/components/stringouts/stringout-player.tsx";
import { Button } from "#/components/ui/button.tsx";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "#/components/ui/dropdown-menu.tsx";
import { Input } from "#/components/ui/input.tsx";
import { Label } from "#/components/ui/label.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { Textarea } from "#/components/ui/textarea.tsx";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import { ApiRequestError } from "#/lib/api.ts";
import { toastApiError } from "#/lib/api-errors.ts";
import { useRegisterCommands } from "#/lib/commands.ts";
import {
	downloadTimeline,
	type StringoutItemInput,
	TIMELINE_EXPORTS,
	useAddStringoutItems,
	useDeleteStringout,
	useSetStringoutItems,
	useStringout,
	useUpdateStringout,
} from "#/lib/queries/stringouts.ts";
import { useCanEdit } from "#/lib/queries/whoami.ts";
import { formatShortcut, useShortcuts } from "#/lib/shortcuts.ts";
import { useDocumentTitle } from "#/lib/use-document-title.ts";
import { useMobileViewport } from "#/lib/use-mobile-viewport.ts";
import { cn } from "#/lib/utils.ts";
import type { Stringout, StringoutItem, TimelineFormat } from "#shared/schemas/selects.ts";

/** "6 ranges · 1 m 12 s", or "Empty". */
export function stringoutSummary(stringout: Pick<Stringout, "durationSeconds" | "itemCount">) {
	if (stringout.itemCount === 0) return "Empty";
	return `${pluralize(stringout.itemCount, "range")} · ${formatRangeLength(stringout.durationSeconds)}`;
}

const itemKey = (item: StringoutItem) => String(item.position);
const toInput = (item: StringoutItem): StringoutItemInput => ({ selectId: item.selectId, note: item.note });

export function StringoutPage({ teamSlug, stringoutId }: { teamSlug: string; stringoutId: string }) {
	const { data, error, isPending, isFetching, refetch } = useStringout(stringoutId);
	useDocumentTitle(data?.name);
	if (data) return <StringoutView key={stringoutId} stringout={data} teamSlug={teamSlug} />;
	let content: ReactNode;
	let title: string | undefined;
	if (isPending) {
		content = (
			<>
				<Skeleton className="aspect-video w-full max-w-240 rounded-lg" />
				<RangeRowSkeleton rows={4} />
			</>
		);
	} else if (error instanceof ApiRequestError && (error.status === 404 || error.status === 403)) {
		title = "Stringout not found";
		content = (
			<PageState
				icon={<ListBulletsIcon />}
				title="Stringout not found"
				description="It may have been deleted, or it’s in a folder you can’t see."
				action={
					<Button variant="secondary" render={<Link to={stringoutsPath(teamSlug)} />}>
						All stringouts
					</Button>
				}
			/>
		);
	} else {
		title = "Stringout";
		content = <PageError error={error} retrying={isFetching} onRetry={() => void refetch()} />;
	}
	return (
		<>
			<PageHeader crumbs={[{ label: "Stringouts", to: stringoutsPath(teamSlug) }]} title={title} />
			<PageBody width="fluid">{content}</PageBody>
		</>
	);
}

function StringoutView({ stringout, teamSlug }: { stringout: Stringout; teamSlug: string }) {
	const navigate = useNavigate();
	const canEdit = useCanEdit();
	const isPhone = useMobileViewport();
	const update = useUpdateStringout();
	const setItems = useSetStringoutItems();
	const addItems = useAddStringoutItems();
	const remove = useDeleteStringout();
	const items = stringout.items ?? [];
	/* A key that can't see every item can't replace the list (the API's rule). */
	const canReorder = canEdit && stringout.hiddenItemCount === 0;

	const [current, setCurrent] = useState<number | null>(null);
	const onCurrentChange = useCallback((index: number | null) => setCurrent(index), []);
	const [adding, setAdding] = useState(false);
	const [noting, setNoting] = useState<StringoutItem | null>(null);
	const [deleting, setDeleting] = useState(false);
	const [drag, setDrag] = useState<{ from: number; over: number | null; edge: "before" | "after" } | null>(
		null,
	);
	const [description, setDescription] = useState(stringout.description ?? "");
	/* Someone else's change to the notes replaces the field's text. */
	const [seenDescription, setSeenDescription] = useState(stringout.description);
	if (seenDescription !== stringout.description) {
		setSeenDescription(stringout.description);
		setDescription(stringout.description ?? "");
	}

	const commit = (next: StringoutItem[], failure: string) =>
		setItems.mutate(
			{ stringout, items: next.map(toInput) },
			{ onError: (error) => toastApiError(failure, error) },
		);
	const move = (from: number, to: number) => {
		if (!canReorder || to < 0 || to >= items.length || from === to) return;
		const next = [...items];
		const [item] = next.splice(from, 1);
		if (!item) return;
		next.splice(to, 0, item);
		commit(next, "Couldn’t reorder");
	};
	const removeAt = (index: number) => {
		if (!canReorder) return;
		commit(
			items.filter((_, i) => i !== index),
			"Couldn’t remove the range",
		);
	};
	const focusedIndex = () => {
		const id = (document.activeElement?.closest("[data-media-item]") as HTMLElement | null)?.dataset.mediaId;
		return id === undefined ? -1 : items.findIndex((item) => itemKey(item) === id);
	};
	const refocus = (index: number) =>
		requestAnimationFrame(() => {
			const rows = document.querySelectorAll<HTMLElement>("[data-stringout-rows] [data-media-focus]");
			rows[index]?.focus();
		});

	const exportAs = (format: TimelineFormat) =>
		downloadTimeline(stringout, format).catch((error: unknown) => toastApiError("Couldn’t export", error));
	const copyLink = () =>
		void navigator.clipboard
			.writeText(new URL(stringoutsPath(teamSlug, stringout.id), window.location.origin).toString())
			.then(
				() => toast.success("Link copied"),
				() => toast.error("Couldn’t copy the link"),
			);
	const saveDescription = () => {
		const next = description.trim() || null;
		if (next === (stringout.description ?? null)) return;
		update.mutate(
			{ stringout, patch: { description: next } },
			{ onError: (error) => toastApiError("Couldn’t save the notes", error) },
		);
	};

	useShortcuts([
		{
			id: "stringout.add",
			label: "Add selects",
			keys: "A",
			group: "Page",
			enabled: canEdit,
			run: () => setAdding(true),
		},
		{
			id: "stringout.export",
			label: "Export as OpenTimelineIO",
			keys: "Shift+E",
			group: "Page",
			enabled: items.length > 0,
			run: () => void exportAs("otio"),
		},
	]);

	useRegisterCommands("In this stringout", [
		{
			id: "stringout.add",
			label: "Add selects",
			icon: <PlusIcon />,
			shortcut: "A",
			disabled: !canEdit,
			run: () => setAdding(true),
		},
		...TIMELINE_EXPORTS.map((entry) => ({
			id: `stringout.export.${entry.format}`,
			label: `Export as ${entry.label}`,
			icon: <DownloadIcon />,
			disabled: items.length === 0,
			run: () => void exportAs(entry.format),
		})),
		{ id: "stringout.copy-link", label: "Copy link to stringout", icon: <LinkIcon />, run: copyLink },
		{
			id: "stringout.delete",
			label: "Delete stringout…",
			icon: <TrashIcon />,
			disabled: !canEdit,
			run: () => setDeleting(true),
		},
	]);

	const onListKeyDown = (event: React.KeyboardEvent<HTMLUListElement>) => {
		if (!canReorder || (event.target as HTMLElement).closest("[role=menu]")) return;
		const index = focusedIndex();
		if (index < 0) return;
		if (event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
			event.preventDefault();
			const to = index + (event.key === "ArrowUp" ? -1 : 1);
			move(index, to);
			refocus(Math.max(0, Math.min(items.length - 1, to)));
		} else if ((event.key === "Backspace" || event.key === "Delete") && !event.metaKey) {
			event.preventDefault();
			removeAt(index);
			refocus(Math.max(0, Math.min(items.length - 2, index)));
		}
	};

	const rowMenu = (item: StringoutItem, index: number): MenuItem[] => {
		const open: MenuItem = {
			label: "Open at the in point",
			icon: <PlayIcon />,
			to: selectHref(teamSlug, item.select),
		};
		if (!canEdit) return [open];
		return [
			open,
			{ label: "Edit note…", icon: <NotePencilIcon />, onSelect: () => setNoting(item) },
			...(canReorder
				? ([
						{
							label: "Move up",
							icon: <ArrowUpIcon />,
							shortcut: "Alt+ArrowUp",
							disabled: index === 0,
							onSelect: () => move(index, index - 1),
						},
						{
							label: "Move down",
							icon: <ArrowDownIcon />,
							shortcut: "Alt+ArrowDown",
							disabled: index === items.length - 1,
							onSelect: () => move(index, index + 1),
						},
						{ kind: "separator" },
						{
							label: "Remove from stringout",
							icon: <TrashIcon />,
							shortcut: "Backspace",
							tone: "destructive",
							onSelect: () => removeAt(index),
						},
					] satisfies MenuItem[])
				: []),
		];
	};

	const exportMenu = (
		<DropdownMenu>
			<KeyTooltip label="Export for an editor" shortcut={formatShortcut("Shift+E")} side="bottom">
				<DropdownMenuTrigger
					render={
						isPhone ? (
							<Button variant="ghost" size="icon-lg" aria-label="Export" disabled={items.length === 0} />
						) : (
							<Button variant="secondary" size="sm" disabled={items.length === 0} />
						)
					}
				>
					<DownloadIcon />
					{isPhone ? null : "Export"}
				</DropdownMenuTrigger>
			</KeyTooltip>
			<DropdownMenuContent align="end" className="min-w-52">
				{TIMELINE_EXPORTS.map((entry) => (
					<DropdownMenuItem key={entry.format} onClick={() => void exportAs(entry.format)}>
						<span className="min-w-0 flex-1">{entry.label}</span>
						<span className="font-mono text-mini text-muted-foreground">.{entry.extension}</span>
					</DropdownMenuItem>
				))}
			</DropdownMenuContent>
		</DropdownMenu>
	);

	let rows: ReactNode;
	if (items.length === 0) {
		rows = (
			<EmptyPanel
				icon={<ListBulletsIcon />}
				title="No ranges yet"
				description={
					canEdit
						? "Add selects to play them back to back and export the cut."
						: "Nobody has added a select yet."
				}
				action={
					canEdit ? (
						<Button variant="secondary" size="sm" render={<Link to={selectsPath(teamSlug)} />}>
							Browse selects
						</Button>
					) : undefined
				}
			/>
		);
	} else {
		rows = (
			<RangeList label="Ranges in order" onKeyDown={onListKeyDown} className="-mx-3 max-md:mx-0">
				{items.map((item, index) => (
					<RangeRow
						key={itemKey(item)}
						range={{ ...item.select, id: itemKey(item) }}
						clipTitle={null}
						note={item.note ?? item.select.note}
						href={selectHref(teamSlug, item.select)}
						place={index + 1}
						playing={current === index}
						menu={<MenuItems items={rowMenu(item, index)} />}
						reorder={
							canReorder && !isPhone
								? {
										draggable: true,
										dragging: drag?.from === index,
										dropEdge: drag && drag.over === index && drag.from !== index ? drag.edge : null,
										onDragStart: (event) => {
											event.dataTransfer.effectAllowed = "move";
											event.dataTransfer.setData("text/plain", item.select.name);
											setDrag({ from: index, over: null, edge: "before" });
										},
										onDragOver: (event) => {
											if (!drag) return;
											event.preventDefault();
											const box = event.currentTarget.getBoundingClientRect();
											const edge = event.clientY < box.top + box.height / 2 ? "before" : "after";
											if (drag.over !== index || drag.edge !== edge) setDrag({ ...drag, over: index, edge });
										},
										onDrop: (event) => {
											event.preventDefault();
											if (!drag) return;
											let to = drag.edge === "before" ? index : index + 1;
											if (drag.from < to) to -= 1;
											move(drag.from, to);
											setDrag(null);
										},
										onDragEnd: () => setDrag(null),
									}
								: undefined
						}
					/>
				))}
			</RangeList>
		);
	}

	return (
		<>
			<PageHeader
				crumbs={[{ label: "Stringouts", to: stringoutsPath(teamSlug) }]}
				title={stringout.name}
				renameLabel="Stringout name"
				onRename={
					canEdit
						? (next) =>
								update.mutateAsync({ stringout, patch: { name: next } }).catch((error: unknown) => {
									toastApiError(`Couldn’t rename “${stringout.name}”`, error);
									throw error;
								})
						: undefined
				}
				status={
					<span className="text-mini whitespace-nowrap text-muted-foreground tabular-nums max-md:hidden">
						{stringoutSummary(stringout)}
					</span>
				}
				actions={
					<>
						{canEdit ? (
							<KeyTooltip label="Add selects" shortcut={formatShortcut("A")} side="bottom">
								{isPhone ? (
									<Button
										variant="ghost"
										size="icon-lg"
										aria-label="Add selects"
										onClick={() => setAdding(true)}
									>
										<PlusIcon />
									</Button>
								) : (
									<Button variant="secondary" size="sm" onClick={() => setAdding(true)}>
										<PlusIcon />
										Add selects
									</Button>
								)}
							</KeyTooltip>
						) : null}
						{exportMenu}
					</>
				}
				menuLabel="More for this stringout"
				menu={[
					"rename",
					{ label: "Copy link", icon: <LinkIcon />, onSelect: copyLink },
					...(canEdit
						? ([
								{ kind: "separator" },
								{
									label: "Delete stringout…",
									icon: <TrashIcon />,
									tone: "destructive",
									onSelect: () => setDeleting(true),
								},
							] satisfies MenuItem[])
						: []),
				]}
			/>
			<PageBody width="fluid">
				{/* ≥1280px: the play-through and notes on the left (pinned while
				    the ranges scroll), the ranges on the right. Narrower, they stack. */}
				<div
					className={cn(
						"grid grid-cols-1 gap-8",
						/* An empty stringout stacks: notes over the empty panel. */
						items.length > 0 && "xl:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)] xl:items-start",
					)}
				>
					<div
						className={cn(
							"flex min-w-0 flex-col gap-6",
							items.length > 0 ? "xl:sticky xl:top-0" : "max-w-240",
						)}
					>
						{items.length > 0 ? <StringoutPlayer items={items} onCurrentChange={onCurrentChange} /> : null}
						{stringout.hiddenItemCount > 0 || stringout.missingItemCount > 0 ? (
							<CardBanner tone="warn" icon={<WarningCircleIcon />} className="rounded-lg border-b-0">
								{[
									stringout.hiddenItemCount > 0
										? `${pluralize(stringout.hiddenItemCount, "range")} on videos you can’t see ${stringout.hiddenItemCount === 1 ? "is" : "are"} left out, so the order can’t be changed here.`
										: null,
									stringout.missingItemCount > 0
										? `${pluralize(stringout.missingItemCount, "range")} lost ${stringout.missingItemCount === 1 ? "its" : "their"} select or video.`
										: null,
								]
									.filter(Boolean)
									.join(" ")}
							</CardBanner>
						) : null}
						{canEdit || stringout.description ? (
							<div className="flex flex-col gap-2">
								<Label htmlFor="stringout-notes" className="text-small text-muted-foreground">
									Notes
								</Label>
								<Textarea
									id="stringout-notes"
									value={description}
									readOnly={!canEdit}
									maxLength={5000}
									placeholder="What this cut is for, what’s missing"
									onChange={(event) => setDescription(event.target.value)}
									onBlur={saveDescription}
									className="min-h-10"
								/>
							</div>
						) : null}
					</div>
					<div data-stringout-rows className="flex min-w-0 flex-col">
						{rows}
					</div>
				</div>
			</PageBody>

			{adding ? (
				<AddSelectsDialog
					pending={addItems.isPending}
					onClose={() => setAdding(false)}
					onAdd={(selectIds) =>
						addItems.mutate(
							{ stringoutId: stringout.id, items: selectIds.map((selectId) => ({ selectId })) },
							{
								onSuccess: () => {
									setAdding(false);
									toast.success(`Added ${pluralize(selectIds.length, "select")}`);
								},
								onError: (error) => toastApiError("Couldn’t add the selects", error),
							},
						)
					}
				/>
			) : null}
			{noting ? (
				<ItemNoteDialog
					item={noting}
					onClose={() => setNoting(null)}
					onSave={(note) => {
						setNoting(null);
						commit(
							items.map((item) => (item === noting ? { ...item, note } : item)),
							"Couldn’t save the note",
						);
					}}
				/>
			) : null}
			<ConfirmDialog
				open={deleting}
				onOpenChange={setDeleting}
				title={`Delete “${stringout.name}”?`}
				description="Its selects and videos stay; only this order and its notes go."
				confirmLabel="Delete stringout"
				tone="destructive"
				pending={remove.isPending}
				onConfirm={() =>
					remove.mutate(stringout, {
						onSuccess: () => void navigate({ to: stringoutsPath(teamSlug) }),
						onError: (error) => toastApiError("Couldn’t delete the stringout", error),
						onSettled: () => setDeleting(false),
					})
				}
			/>
		</>
	);
}

/* A place's own note: “Open on the wide”, separate from the select's note. */
function ItemNoteDialog({
	item,
	onClose,
	onSave,
}: {
	item: StringoutItem;
	onClose: () => void;
	onSave: (note: string | null) => void;
}) {
	const [note, setNote] = useState(item.note ?? "");
	return (
		<SheetDialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title="Note for this place"
			description={item.select.name}
			confirmLabel="Save note"
			submitOnEnter
			onConfirm={() => onSave(note.trim() || null)}
		>
			<SheetDialogField label="Note">
				{(id) => (
					<Input
						id={id}
						value={note}
						autoFocus
						autoComplete="off"
						maxLength={1000}
						placeholder="Open on the wide"
						onChange={(event) => setNote(event.target.value)}
					/>
				)}
			</SheetDialogField>
		</SheetDialog>
	);
}
