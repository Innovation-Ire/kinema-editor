import { useQueries } from "@tanstack/react-query";
import { useRef, useState } from "react";

import { CaretRightIcon, FolderIcon } from "#/components/icons/icons.tsx";
import { RemovableChip } from "#/components/kit/removable-chip.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Checkbox } from "#/components/ui/checkbox.tsx";
import { Label } from "#/components/ui/label.tsx";
import { folderQueryOptions, useFolders } from "#/lib/queries/folders.ts";
import { cn } from "#/lib/utils.ts";
import type { Folder } from "#shared/contract.ts";

/* The folders a key or webhook is limited to: the team's folder tree, one
   level at a time, with a checkbox per folder. Choosing a folder includes
   everything under it, so its subfolders show as included and can't be
   picked on their own; choosing a parent drops any of its subfolders that
   were picked before. With `limitTo` (editing a key, which may only
   narrow) only folders inside those can be chosen. */

/* Names and ancestor chains for folder ids, from each folder's own page
   (its path). Shared with the summaries that name a key's folders. */
export function useFolderDetails(ids: readonly string[]) {
	const results = useQueries({ queries: ids.map((id) => folderQueryOptions(id)) });
	const details = new Map<string, { name: string; ancestors: string[] }>();
	results.forEach((result, index) => {
		const id = ids[index];
		if (!id || !result.data) return;
		details.set(id, {
			name: result.data.folder.name,
			ancestors: result.data.path.map((crumb) => crumb.id).filter((crumbId) => crumbId !== id),
		});
	});
	return { details, pending: results.some((result) => result.isPending) };
}

export function FolderPicker({
	value,
	onChange,
	limitTo = null,
	label = "Folders",
}: {
	value: readonly string[];
	onChange: (ids: string[]) => void;
	limitTo?: readonly string[] | null;
	label?: string;
}) {
	const { details } = useFolderDetails(value);
	/* Ancestors learned from the rows on screen, for folders picked here. */
	const seen = useRef(new Map<string, { name: string; ancestors: string[] }>());
	const ancestorsOf = (id: string) => seen.current.get(id)?.ancestors ?? details.get(id)?.ancestors ?? [];
	const nameOf = (id: string) => seen.current.get(id)?.name ?? details.get(id)?.name;

	const toggle = (folder: Folder, ancestors: string[], checked: boolean) => {
		seen.current.set(folder.id, { name: folder.name, ancestors });
		if (checked) {
			onChange([...value.filter((id) => !ancestorsOf(id).includes(folder.id)), folder.id]);
		} else {
			onChange(value.filter((id) => id !== folder.id));
		}
	};

	return (
		<div className="flex min-w-0 flex-col gap-2.5">
			{value.length > 0 ? (
				<ul aria-label={`Chosen ${label.toLowerCase()}`} className="flex flex-wrap gap-1.5">
					{value.map((id) => (
						<RemovableChip
							key={id}
							render={<li />}
							icon={<FolderIcon />}
							removeLabel={`Remove ${nameOf(id) ?? "folder"}`}
							onRemove={() => onChange(value.filter((entry) => entry !== id))}
						>
							{nameOf(id) ?? "Loading…"}
						</RemovableChip>
					))}
				</ul>
			) : null}
			<fieldset
				aria-label={label}
				className="m-0 flex max-h-72 min-w-0 flex-col overflow-y-auto overscroll-contain rounded-lg border-0 bg-inset p-0 py-1 shadow-(--shadow-inset)"
			>
				<FolderLevel
					parentId={null}
					ancestors={[]}
					depth={0}
					value={value}
					limitTo={limitTo}
					onToggle={toggle}
				/>
			</fieldset>
		</div>
	);
}

function FolderLevel({
	parentId,
	ancestors,
	depth,
	value,
	limitTo,
	onToggle,
}: {
	parentId: string | null;
	ancestors: string[];
	depth: number;
	value: readonly string[];
	limitTo: readonly string[] | null;
	onToggle: (folder: Folder, ancestors: string[], checked: boolean) => void;
}) {
	const level = useFolders(parentId);
	const indent = { paddingInlineStart: `${12 + depth * 20}px` };
	if (level.isPending) {
		return (
			<div style={indent} className="loading-reveal py-1.5 pr-3 text-mini text-muted-foreground">
				Loading folders…
			</div>
		);
	}
	if (level.isError) {
		return (
			<div style={indent} className="flex items-center gap-2 py-1.5 pr-3 text-mini text-muted-foreground">
				Couldn’t load folders.
				<Button variant="link" size="inline" onClick={() => void level.refetch()}>
					Try again
				</Button>
			</div>
		);
	}
	if (level.data.data.length === 0) {
		return (
			<div style={indent} className="py-1.5 pr-3 text-mini text-muted-foreground">
				{parentId === null ? "No folders yet" : "No subfolders"}
			</div>
		);
	}
	return (
		<ul className="flex flex-col">
			{level.data.data.map((folder) => (
				<FolderNode
					key={folder.id}
					folder={folder}
					ancestors={ancestors}
					depth={depth}
					value={value}
					limitTo={limitTo}
					onToggle={onToggle}
				/>
			))}
		</ul>
	);
}

function FolderNode({
	folder,
	ancestors,
	depth,
	value,
	limitTo,
	onToggle,
}: {
	folder: Folder;
	ancestors: string[];
	depth: number;
	value: readonly string[];
	limitTo: readonly string[] | null;
	onToggle: (folder: Folder, ancestors: string[], checked: boolean) => void;
}) {
	const [open, setOpen] = useState(false);
	const checked = value.includes(folder.id);
	const implied = ancestors.some((id) => value.includes(id));
	const outsideLimit =
		limitTo !== null && !limitTo.includes(folder.id) && !ancestors.some((id) => limitTo.includes(id));
	const disabled = implied || outsideLimit;
	const childAncestors = [...ancestors, folder.id];
	return (
		<li className="flex flex-col">
			<div
				className="flex h-8 min-w-0 items-center gap-1 pr-3"
				style={{ paddingInlineStart: `${4 + depth * 20}px` }}
			>
				<Button
					type="button"
					variant="ghost"
					size="icon-xs"
					aria-label={open ? `Collapse ${folder.name}` : `Expand ${folder.name}`}
					aria-expanded={open}
					onClick={() => setOpen((next) => !next)}
					className="text-muted-foreground"
				>
					<CaretRightIcon
						className={cn("transition-transform duration-(--duration-fast)", open && "rotate-90")}
					/>
				</Button>
				<Label
					className={cn(
						"min-w-0 flex-1 gap-2 text-regular font-normal",
						outsideLimit && !implied && "text-muted-foreground",
					)}
					title={
						implied
							? "Included with the folder above"
							: outsideLimit
								? "Outside the key’s current folders. Keys can only narrow."
								: undefined
					}
				>
					<Checkbox
						checked={checked || implied}
						disabled={disabled}
						onCheckedChange={(next) => onToggle(folder, ancestors, next)}
					/>
					<FolderIcon className="size-3.5 text-muted-foreground" />
					<span className="min-w-0 truncate">{folder.name}</span>
					{implied ? <span className="shrink-0 text-mini text-muted-foreground">Included</span> : null}
				</Label>
			</div>
			{open ? (
				<FolderLevel
					parentId={folder.id}
					ancestors={childAncestors}
					depth={depth + 1}
					value={value}
					limitTo={limitTo}
					onToggle={onToggle}
				/>
			) : null}
		</li>
	);
}
