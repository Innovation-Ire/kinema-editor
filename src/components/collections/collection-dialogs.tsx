import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { toast } from "sonner";
import type { FolderFilter } from "#/components/folders/folder-filters.ts";
import { pluralize } from "#/components/folders/format.ts";
import { CaretDownIcon, PlusIcon, StackIcon } from "#/components/icons/icons.tsx";
import { ConfirmDialog, ConfirmSubject } from "#/components/kit/confirm-dialog.tsx";
import { SegmentedControl } from "#/components/kit/segmented-control.tsx";
import { SheetDialog, SheetDialogField } from "#/components/kit/sheet-dialog.tsx";
import { teamPath } from "#/components/shell/paths.ts";
import { Button } from "#/components/ui/button.tsx";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "#/components/ui/dropdown-menu.tsx";
import { Input } from "#/components/ui/input.tsx";
import { toastApiError } from "#/lib/api-errors.ts";
import {
	useCollectionMembers,
	useCollections,
	useCreateCollection,
	useDeleteCollection,
} from "#/lib/queries/collections.ts";
import type { Collection, SmartFilter } from "#shared/schemas/selects.ts";
import { filterFromFolderView, ruleChips } from "./smart-filter.ts";

/* Making collections and filling them: the create dialog (from the
   sidebar's +, a folder's ⋯ "Save as smart collection…" and the search
   page's ⋯), the "Add to collection" menu a selection bar carries, and the
   delete confirm. */

const NAME_MAX = 120;

export function collectionPath(teamSlug: string, collectionId: string) {
	return `${teamPath(teamSlug)}/c/${encodeURIComponent(collectionId)}`;
}

export type CollectionDraft =
	| { kind: "choose" }
	| { kind: "manual"; name?: string; videoIds?: readonly string[] }
	| {
			kind: "smart";
			name?: string;
			filter: SmartFilter;
			/* The rules as the dialog lists them. */
			rules: readonly string[];
			/* Filters the view had that a saved filter can't keep. */
			dropped?: readonly string[];
	  };

/* A folder page's view (its tab and filters) as a smart collection draft,
   for the folder's ⋯ "Save as smart collection…". */
export function folderViewDraft(
	folder: { id: string; name: string },
	tab: "all" | "cuts" | "raw" | "photos",
	filters: readonly FolderFilter[],
): CollectionDraft {
	const { filter, dropped } = filterFromFolderView(folder.id, tab, filters);
	const rules = ruleChips(filter, (id) => (id === folder.id ? folder.name : undefined)).map(
		(chip) => chip.label,
	);
	return { kind: "smart", name: folder.name, filter, rules, dropped };
}

/* New collection. `choose` (the sidebar's +) lets you pick manual or
   smart; a smart one starts with no rules and opens on its page to get
   them. Creating opens the collection, unless it was made from a
   selection, which stays where it was and says so in a toast. */
export function CreateCollectionDialog({
	teamSlug,
	draft,
	onClose,
}: {
	teamSlug: string;
	draft: CollectionDraft;
	onClose: () => void;
}) {
	const navigate = useNavigate();
	const create = useCreateCollection();
	const [name, setName] = useState(draft.kind === "choose" ? "" : (draft.name ?? ""));
	const [kind, setKind] = useState<"manual" | "smart">(draft.kind === "smart" ? "smart" : "manual");
	const trimmed = name.trim();
	const fromSelection = draft.kind === "manual" && (draft.videoIds?.length ?? 0) > 0;

	const submit = () => {
		if (!trimmed) return;
		const body =
			draft.kind === "smart"
				? { kind: "smart" as const, name: trimmed, filter: draft.filter }
				: kind === "smart"
					? { kind: "smart" as const, name: trimmed, filter: {} }
					: {
							kind: "manual" as const,
							name: trimmed,
							videoIds: draft.kind === "manual" ? draft.videoIds : undefined,
						};
		create.mutate(body, {
			onSuccess: ({ collection }) => {
				onClose();
				const href = collectionPath(teamSlug, collection.id);
				if (fromSelection) {
					toast.success(`Added ${pluralize(collection.videoCount ?? 0, "video")} to “${collection.name}”`, {
						action: { label: "Open", onClick: () => void navigate({ to: href }) },
					});
				} else {
					void navigate({ to: href });
				}
			},
			onError: (error) => toastApiError("Couldn’t create the collection", error),
		});
	};

	const description =
		draft.kind === "smart"
			? "Saves these rules. Videos that match them now or later show up by themselves."
			: fromSelection
				? `A list you add to by hand, starting with ${pluralize(draft.videoIds?.length ?? 0, "video")}.`
				: kind === "smart"
					? "Saved rules over the library: new videos that match show up by themselves."
					: "A list of videos you add to by hand, in the order you add them.";

	return (
		<SheetDialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title={draft.kind === "smart" ? "Save as smart collection" : "New collection"}
			description={description}
			confirmLabel="Create collection"
			confirmDisabled={trimmed.length === 0}
			pending={create.isPending}
			submitOnEnter
			onConfirm={submit}
		>
			{draft.kind === "choose" ? (
				<SheetDialogField label="Type">
					<SegmentedControl<"manual" | "smart">
						aria-label="Collection type"
						value={kind}
						onValueChange={setKind}
						options={[
							{ value: "manual", label: "Manual" },
							{ value: "smart", label: "Smart" },
						]}
					/>
				</SheetDialogField>
			) : null}
			<SheetDialogField label="Name">
				{(id) => (
					<Input
						id={id}
						value={name}
						autoFocus
						autoComplete="off"
						maxLength={NAME_MAX}
						disabled={create.isPending}
						placeholder={kind === "smart" ? "Raw clips in review" : "Hero takes"}
						onChange={(event) => setName(event.target.value)}
					/>
				)}
			</SheetDialogField>
			{draft.kind === "smart" ? (
				<SheetDialogField label="Rules">
					<ul className="flex flex-wrap gap-toolbar">
						{draft.rules.map((rule) => (
							<li
								key={rule}
								className="flex h-7 items-center rounded-md bg-control px-2.5 text-mini text-foreground"
							>
								{rule}
							</li>
						))}
					</ul>
					{draft.dropped && draft.dropped.length > 0 ? (
						<p className="text-small text-muted-foreground">
							Not saved, because a smart collection can’t filter by them: {draft.dropped.join(", ")}.
						</p>
					) : null}
				</SheetDialogField>
			) : null}
		</SheetDialog>
	);
}

/* The selection bar's "Add to collection": a menu of manual collections
   (newest change first) and "New collection…". Adding is undoable from
   the toast. */
export function AddToCollectionMenu({
	teamSlug,
	videoIds,
	onAdded,
	excludeId,
}: {
	teamSlug: string;
	videoIds: readonly string[];
	onAdded?: () => void;
	/* The collection on screen, which can't take its own videos. */
	excludeId?: string;
}) {
	const [open, setOpen] = useState(false);
	const [creating, setCreating] = useState(false);
	const collections = useCollections({ enabled: open });
	const members = useCollectionMembers();
	const manual = (collections.data ?? []).filter(
		(collection) => collection.kind === "manual" && collection.id !== excludeId,
	);

	const add = (collection: Collection) => {
		const already = new Set(collection.videoIds ?? []);
		const fresh = videoIds.filter((id) => !already.has(id));
		if (fresh.length === 0) {
			toast(`Already in “${collection.name}”`);
			onAdded?.();
			return;
		}
		members.mutate(
			{ collectionId: collection.id, add: fresh },
			{
				onSuccess: () => {
					onAdded?.();
					toast.success(`Added ${pluralize(fresh.length, "video")} to “${collection.name}”`, {
						action: {
							label: "Undo",
							onClick: () =>
								members.mutate(
									{ collectionId: collection.id, remove: fresh },
									{ onError: (error) => toastApiError("Couldn’t undo", error) },
								),
						},
					});
				},
				onError: (error) => toastApiError(`Couldn’t add to “${collection.name}”`, error),
			},
		);
	};

	return (
		<>
			<DropdownMenu open={open} onOpenChange={setOpen}>
				<DropdownMenuTrigger render={<Button variant="ghost" size="sm" />}>
					<StackIcon />
					Add to collection
					<CaretDownIcon className="size-3 text-muted-foreground" />
				</DropdownMenuTrigger>
				<DropdownMenuContent side="top" align="start" className="max-h-80 min-w-56">
					{manual.length > 0 ? (
						<>
							<DropdownMenuGroup>
								<DropdownMenuLabel>Collections</DropdownMenuLabel>
								{manual.map((collection) => (
									<DropdownMenuItem key={collection.id} onClick={() => add(collection)}>
										<StackIcon />
										<span className="min-w-0 flex-1 truncate">{collection.name}</span>
										<span className="text-mini text-muted-foreground tabular-nums">
											{collection.videoCount ?? 0}
										</span>
									</DropdownMenuItem>
								))}
							</DropdownMenuGroup>
							<DropdownMenuSeparator />
						</>
					) : collections.isPending ? (
						<DropdownMenuGroup>
							<DropdownMenuLabel>Loading collections…</DropdownMenuLabel>
						</DropdownMenuGroup>
					) : null}
					<DropdownMenuItem onClick={() => setCreating(true)}>
						<PlusIcon />
						New collection…
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
			{creating ? (
				<CreateCollectionDialog
					teamSlug={teamSlug}
					draft={{ kind: "manual", videoIds }}
					onClose={() => {
						setCreating(false);
						onAdded?.();
					}}
				/>
			) : null}
		</>
	);
}

export function DeleteCollectionDialog({
	collection,
	onClose,
	onDeleted,
}: {
	collection: Collection;
	onClose: () => void;
	onDeleted: () => void;
}) {
	const remove = useDeleteCollection();
	return (
		<ConfirmDialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title="Delete this collection?"
			description="Its videos stay where they are; only the collection goes."
			subject={
				<ConfirmSubject
					icon={<StackIcon />}
					title={collection.name}
					meta={
						collection.kind === "manual" ? pluralize(collection.videoCount ?? 0, "video") : "Smart collection"
					}
				/>
			}
			confirmLabel="Delete collection"
			pending={remove.isPending}
			onConfirm={() =>
				remove.mutate(collection, {
					onSuccess: () => {
						toast.success(`Deleted “${collection.name}”`);
						onDeleted();
					},
					onError: (error) => toastApiError("Couldn’t delete the collection", error),
				})
			}
		/>
	);
}
