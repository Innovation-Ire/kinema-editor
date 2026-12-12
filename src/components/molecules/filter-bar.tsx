import { type ReactNode, useState } from "react";
import { FilterIcon } from "#/components/icons/icons.tsx";
import { Button } from "#/components/ui/button.tsx";
import {
	CommandEmpty,
	CommandInput,
	CommandItem,
	CommandList,
	PickerCommand,
} from "#/components/ui/command.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "#/components/ui/popover.tsx";

/* The filters on a list (collections, search, the audit log): the page's
   ToggleChips and RemovableChips, then a trailing "Filter" ghost xs key
   that opens a searchable menu of the fields to filter by. Place it in a
   PageToolbar's start slot; it scrolls there on phones. */
export type FilterField = {
	id: string;
	label: string;
	icon?: ReactNode;
};

export function FilterBar({
	children,
	fields,
	onAddFilter,
}: {
	/* The chips: ToggleChip for presets, RemovableChip for applied filters. */
	children?: ReactNode;
	fields: readonly FilterField[];
	onAddFilter: (fieldId: string) => void;
}) {
	const [open, setOpen] = useState(false);
	return (
		<div className="flex items-center gap-toolbar">
			{children}
			{fields.length > 0 ? (
				<Popover open={open} onOpenChange={setOpen}>
					<PopoverTrigger
						render={<Button variant="ghost" size="xs" className="shrink-0 text-muted-foreground" />}
					>
						<FilterIcon />
						Filter
					</PopoverTrigger>
					<PopoverContent align="start" motion="menu" className="w-56 p-0">
						<PickerCommand>
							<CommandInput placeholder="Filter by…" />
							<CommandList>
								<CommandEmpty>No fields</CommandEmpty>
								{fields.map((field) => (
									<CommandItem
										key={field.id}
										value={field.label}
										onSelect={() => {
											setOpen(false);
											onAddFilter(field.id);
										}}
									>
										{field.icon}
										{field.label}
									</CommandItem>
								))}
							</CommandList>
						</PickerCommand>
					</PopoverContent>
				</Popover>
			) : null}
		</div>
	);
}
