import type * as React from "react";

import { cn } from "#/lib/utils.ts";

/* ButtonGroup: keys fused into one split control ("Squash and merge ▾"),
   like InputGroup's `attached` edge. The children are real Buttons of one
   size; the group squares their inner corners and leaves a 1px seam
   between them, so each half keeps its own face, hover and focus ring
   while the pair reads as one key. The outer corners keep the size's
   radius.

     <ButtonGroup aria-label="Merge">
       <Button variant="primary" className="flex-1">Merge</Button>
       <Button variant="primary" size="icon" aria-label="Options"><CaretDownIcon /></Button>
     </ButtonGroup> */
function ButtonGroup({ className, ...props }: React.ComponentProps<"div">) {
	return (
		// biome-ignore lint/a11y/useSemanticElements: a fieldset would add a legend and form semantics to a pair of keys
		<div
			role="group"
			data-slot="button-group"
			className={cn(
				"flex min-w-0 items-stretch gap-px",
				"[&>*:not(:first-child)]:rounded-l-none [&>*:not(:last-child)]:rounded-r-none",
				/* Keep a focused half's ring above its neighbour. */
				"[&>*:focus-visible]:z-[1]",
				className,
			)}
			{...props}
		/>
	);
}

export { ButtonGroup };
