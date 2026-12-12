import { CheckIcon } from "#/components/icons/icons.tsx";
import { cn } from "#/lib/utils.ts";

/* The one selected-row marker: a 16px check in foreground ink, in the row's
   trailing 16px slot (ui/menu.ts). Select, menu radio rows and every picker
   (model, project, branch, sandbox) mark the chosen row with it, so "this
   one is picked" reads the same everywhere.

   The slot is always reserved, so the panel's width never depends on which
   row is chosen. Pass `selected`
   from your own state; leave it out inside a Base UI item and the check
   follows the item's data-selected (Select) or data-checked (menu radio)
   attribute. Decorative: the row's role (option, menuitemradio) already
   exposes the state. */
function SelectionCheck({ selected, className }: { selected?: boolean; className?: string }) {
	return (
		<span
			aria-hidden
			data-slot="selection-check"
			data-selected={selected ? "" : undefined}
			className={cn(
				"grid size-4 shrink-0 place-items-center text-foreground opacity-0 transition-opacity duration-(--duration-fast) ease-swap",
				selected === undefined
					? "in-data-checked:opacity-100 in-data-selected:opacity-100"
					: selected && "opacity-100",
				className,
			)}
		>
			{/* `text-current` opts out of the rows' muted svg fallback, so the
			    check takes this ink. */}
			<CheckIcon className="size-4 text-current" />
		</span>
	);
}

export { SelectionCheck };
