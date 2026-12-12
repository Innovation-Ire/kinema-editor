import { useState } from "react";
import { toast } from "sonner";
import { pluralize } from "#/components/folders/format.ts";
import { CheckIcon, ListBulletsIcon, PlusIcon } from "#/components/icons/icons.tsx";
import { SheetDialog, SheetDialogField } from "#/components/kit/sheet-dialog.tsx";
import { SELECT_COLOR_LABEL, SelectColorDot } from "#/components/molecules/selects/stringout.tsx";
import { Button } from "#/components/ui/button.tsx";
import {
	CommandEmpty,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandList,
	PickerCommand,
} from "#/components/ui/command.tsx";
import { Input } from "#/components/ui/input.tsx";
import { Textarea } from "#/components/ui/textarea.tsx";
import { toastApiError } from "#/lib/api-errors.ts";
import { useUpdateSelect } from "#/lib/queries/selects.ts";
import { useAddStringoutItems, useCreateStringout, useStringouts } from "#/lib/queries/stringouts.ts";
import { cn } from "#/lib/utils.ts";
import { MAX_SELECT_TAGS, SELECT_COLORS, type Select, type SelectColor } from "#shared/schemas/selects.ts";

/* The Selects page's dialogs: edit one select, tag many, and put selects
   in a stringout. Each is a SheetDialog (a bottom sheet on phones). */

/** "hero, wide , broll" → ["hero", "wide", "broll"], de-duplicated ignoring case. */
export function parseTags(text: string) {
	const seen = new Set<string>();
	const tags: string[] = [];
	for (const raw of text.split(",")) {
		const tag = raw.trim().slice(0, 50);
		if (!tag || seen.has(tag.toLowerCase())) continue;
		seen.add(tag.toLowerCase());
		tags.push(tag);
	}
	return tags.slice(0, MAX_SELECT_TAGS);
}

/** A row of the eight label colours plus none, as a radio group of swatches. */
export function ColorPicker({
	value,
	onChange,
}: {
	value: SelectColor | null;
	onChange: (color: SelectColor | null) => void;
}) {
	const options: (SelectColor | null)[] = [null, ...SELECT_COLORS];
	return (
		<div role="radiogroup" aria-label="Label colour" className="flex flex-wrap gap-1">
			{options.map((color) => {
				const checked = value === color;
				const label = color ? SELECT_COLOR_LABEL[color] : "None";
				return (
					<Button
						key={color ?? "none"}
						type="button"
						role="radio"
						aria-checked={checked}
						aria-label={label}
						title={label}
						variant="ghost"
						size="icon-sm"
						data-touch-target
						onClick={() => onChange(color)}
						className={cn(checked && "bg-state-selected hover:bg-state-selected")}
					>
						<SelectColorDot color={color} className="size-3" />
					</Button>
				);
			})}
		</div>
	);
}

/** Name, note, tags and colour of one select, sent with its etag. */
export function EditSelectDialog({ select, onClose }: { select: Select; onClose: () => void }) {
	const [name, setName] = useState(select.name);
	const [note, setNote] = useState(select.note ?? "");
	const [tags, setTags] = useState(select.tags.join(", "));
	const [color, setColor] = useState<SelectColor | null>(select.color);
	const update = useUpdateSelect();
	const trimmed = name.trim();
	return (
		<SheetDialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title="Edit select"
			description={`${select.startTimecode} → ${select.endTimecode}`}
			confirmLabel="Save"
			confirmDisabled={trimmed.length === 0}
			pending={update.isPending}
			submitOnEnter
			onConfirm={() =>
				update.mutate(
					{
						select,
						patch: { name: trimmed, note: note.trim() || null, tags: parseTags(tags), color },
					},
					{
						onSuccess: onClose,
						onError: (error) => toastApiError("Couldn’t save the select", error),
					},
				)
			}
		>
			<SheetDialogField label="Name">
				{(id) => (
					<Input
						id={id}
						value={name}
						autoFocus
						autoComplete="off"
						maxLength={200}
						onChange={(event) => setName(event.target.value)}
					/>
				)}
			</SheetDialogField>
			<SheetDialogField label="Note">
				{(id) => (
					<Textarea
						id={id}
						value={note}
						maxLength={5000}
						placeholder="What makes this take"
						onChange={(event) => setNote(event.target.value)}
					/>
				)}
			</SheetDialogField>
			<SheetDialogField label="Tags" hint="Separate tags with commas.">
				{(id) => (
					<Input
						id={id}
						value={tags}
						autoComplete="off"
						placeholder="hero, wide"
						onChange={(event) => setTags(event.target.value)}
					/>
				)}
			</SheetDialogField>
			<SheetDialogField label="Colour">
				<ColorPicker value={color} onChange={setColor} />
			</SheetDialogField>
		</SheetDialog>
	);
}

/** Adds tags to every select given (what each already has stays). */
export function TagSelectsDialog({
	count,
	pending,
	onClose,
	onConfirm,
}: {
	count: number;
	pending: boolean;
	onClose: () => void;
	onConfirm: (tags: string[]) => void;
}) {
	const [text, setText] = useState("");
	const tags = parseTags(text);
	return (
		<SheetDialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title={`Tag ${pluralize(count, "select")}`}
			description="Adds these tags; tags they already have stay."
			confirmLabel="Add tags"
			confirmDisabled={tags.length === 0}
			pending={pending}
			submitOnEnter
			onConfirm={() => onConfirm(tags)}
		>
			<SheetDialogField label="Tags" hint="Separate tags with commas.">
				{(id) => (
					<Input
						id={id}
						value={text}
						autoFocus
						autoComplete="off"
						placeholder="hero, wide"
						onChange={(event) => setText(event.target.value)}
					/>
				)}
			</SheetDialogField>
		</SheetDialog>
	);
}

/**
 * Puts selects (in the order given) at the end of a stringout: one picked
 * from the list, or a new one named here. Calls `onAdded` with its id.
 */
export function AddToStringoutDialog({
	selectIds,
	onClose,
	onAdded,
}: {
	selectIds: readonly string[];
	onClose: () => void;
	onAdded?: (stringoutId: string, name: string) => void;
}) {
	const stringouts = useStringouts();
	const add = useAddStringoutItems();
	const create = useCreateStringout();
	const [query, setQuery] = useState("");
	const items = selectIds.map((selectId) => ({ selectId }));
	const pending = add.isPending || create.isPending;
	const done = (id: string, name: string) => {
		toast.success(`Added ${pluralize(selectIds.length, "select")} to “${name}”`);
		onAdded?.(id, name);
		onClose();
	};
	const newName = query.trim();
	return (
		<SheetDialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title="Add to stringout"
			description={`${pluralize(selectIds.length, "select")} go at the end, in this order.`}
			confirm={<span />}
			width="sm"
		>
			<PickerCommand className="-mx-1 rounded-lg">
				<CommandInput placeholder="Find or name a stringout…" value={query} onValueChange={setQuery} />
				<CommandList className="max-h-72">
					<CommandEmpty>{stringouts.isPending ? "Loading…" : "No stringouts yet"}</CommandEmpty>
					{newName ? (
						<CommandGroup>
							<CommandItem
								value={`new ${newName}`}
								disabled={pending}
								onSelect={() =>
									create.mutate(
										{ name: newName.slice(0, 200), items },
										{
											onSuccess: (stringout) => done(stringout.id, stringout.name),
											onError: (error) => toastApiError("Couldn’t create the stringout", error),
										},
									)
								}
							>
								<PlusIcon />
								New stringout “{newName}”
							</CommandItem>
						</CommandGroup>
					) : null}
					{stringouts.data && stringouts.data.length > 0 ? (
						<CommandGroup heading="Stringouts">
							{stringouts.data.map((stringout) => (
								<CommandItem
									key={stringout.id}
									value={`${stringout.name} ${stringout.id}`}
									disabled={pending}
									onSelect={() =>
										add.mutate(
											{ stringoutId: stringout.id, items },
											{
												onSuccess: () => done(stringout.id, stringout.name),
												onError: (error) => toastApiError(`Couldn’t add to “${stringout.name}”`, error),
											},
										)
									}
								>
									<ListBulletsIcon />
									<span className="min-w-0 flex-1 truncate">{stringout.name}</span>
									<span className="text-mini text-muted-foreground tabular-nums">
										{pluralize(stringout.itemCount, "range")}
									</span>
									{pending && add.variables?.stringoutId === stringout.id ? <CheckIcon /> : null}
								</CommandItem>
							))}
						</CommandGroup>
					) : null}
				</CommandList>
			</PickerCommand>
		</SheetDialog>
	);
}
