import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import type * as React from "react";

import { XIcon } from "#/components/icons/icons.tsx";
import { Button } from "#/components/ui/button.tsx";
import { cn } from "#/lib/utils.ts";

/* RemovableChip: a value that has been picked and can be taken back out (a
   blocked domain, a selected app, an allowed project). A ToggleChip can't
   carry it: the chip itself isn't a control, only its trailing × is.

   28px on the xs rung (8px radius) on the control fill, a 10px inset before
   the label and 4px after the remove key, so the 20px icon-2xs key sits
   concentric in the chip's end. An optional leading icon; the label
   truncates. `render` swaps the root (an <li> in a list of selections). */
function RemovableChip({
	className,
	children,
	icon,
	onRemove,
	removeLabel,
	disabled,
	render,
	...props
}: useRender.ComponentProps<"span"> & {
	icon?: React.ReactNode;
	onRemove: (event: React.MouseEvent<HTMLButtonElement>) => void;
	/* The remove key's accessible name, e.g. "Remove example.com". */
	removeLabel: string;
	disabled?: boolean;
}) {
	return useRender({
		defaultTagName: "span",
		render,
		props: mergeProps<"span">(
			{
				"data-slot": "removable-chip",
				className: cn(
					"flex h-7 max-w-full min-w-0 items-center gap-1.5 rounded-md bg-control pr-1 pl-2.5 text-mini text-foreground [&>svg]:size-3.5 [&>svg]:shrink-0 [&>svg]:text-muted-foreground",
					className,
				),
				children: (
					<>
						{icon}
						<span data-slot="removable-chip-label" className="min-w-0 truncate">
							{children}
						</span>
						<Button
							type="button"
							variant="ghost"
							size="icon-2xs"
							data-touch-target="y"
							aria-label={removeLabel}
							disabled={disabled}
							onClick={onRemove}
							/* 4px corners: concentric in the 8px chip at its 4px inset. */
							className="rounded-xs text-muted-foreground hover:text-foreground pointer-coarse:after:min-w-8!"
						>
							<XIcon aria-hidden />
						</Button>
					</>
				),
			} as React.ComponentProps<"span">,
			props,
		),
	});
}

export { RemovableChip };
