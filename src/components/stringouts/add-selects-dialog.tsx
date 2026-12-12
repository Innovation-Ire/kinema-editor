import { useMemo, useState } from "react";
import { pluralize } from "#/components/folders/format.ts";
import { SheetDialog } from "#/components/kit/sheet-dialog.tsx";
import { formatRangeLength, SelectColorDot } from "#/components/molecules/selects/stringout.tsx";
import { CheckboxMark } from "#/components/ui/checkbox.tsx";
import {
	CommandEmpty,
	CommandInput,
	CommandItem,
	CommandList,
	PickerCommand,
} from "#/components/ui/command.tsx";
import { useSelects } from "#/lib/queries/selects.ts";

/* Picks selects to append to a stringout: a searchable list (name, clip,
   tags), checked in the order they are picked, which is the order they
   are added in. */
export function AddSelectsDialog({
	pending,
	onClose,
	onAdd,
}: {
	pending: boolean;
	onClose: () => void;
	onAdd: (selectIds: string[]) => void;
}) {
	const query = useSelects({});
	const selects = useMemo(() => query.data?.pages.flatMap((page) => page.data) ?? [], [query.data]);
	const [picked, setPicked] = useState<string[]>([]);
	const toggle = (id: string) =>
		setPicked((current) =>
			current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id],
		);
	return (
		<SheetDialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title="Add selects"
			description="They go at the end, in the order you pick them."
			confirmLabel={picked.length > 0 ? `Add ${pluralize(picked.length, "select")}` : "Add"}
			confirmDisabled={picked.length === 0}
			pending={pending}
			onConfirm={() => onAdd(picked)}
		>
			<PickerCommand className="-mx-1 rounded-lg">
				<CommandInput placeholder="Find a select…" />
				<CommandList className="max-h-80">
					<CommandEmpty>{query.isPending ? "Loading…" : "No selects match"}</CommandEmpty>
					{selects.map((select) => {
						const order = picked.indexOf(select.id);
						return (
							<CommandItem
								key={select.id}
								value={`${select.name} ${select.video?.title ?? ""} ${select.tags.join(" ")} ${select.id}`}
								onSelect={() => toggle(select.id)}
								aria-checked={order >= 0}
							>
								<CheckboxMark checked={order >= 0} />
								<SelectColorDot color={select.color} className={select.color ? undefined : "hidden"} />
								<span className="min-w-0 flex-1 truncate">
									{select.name}
									{select.video ? (
										<span className="text-muted-foreground"> · {select.video.title}</span>
									) : null}
								</span>
								<span className="text-mini text-muted-foreground tabular-nums">
									{order >= 0 ? `#${order + 1} · ` : ""}
									{formatRangeLength(select.durationSeconds)}
								</span>
							</CommandItem>
						);
					})}
				</CommandList>
			</PickerCommand>
		</SheetDialog>
	);
}
