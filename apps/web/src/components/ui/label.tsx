import type * as React from "react";

import { cn } from "#/lib/utils.ts";

function Label({ className, ...props }: React.ComponentProps<"label">) {
	return (
		// biome-ignore lint/a11y/noLabelWithoutControl: reusable Label wrapper receives its control association through consumer-supplied htmlFor
		<label
			data-slot="label"
			className={cn(
				/* Field label: medium ink above the well, a step above the
				   placeholder in the ink ladder (weight and colour, not a
				   near-placeholder grey). A label that wraps
				   a disabled control recedes by ink, not opacity, so a control
				   that already dims itself isn't dimmed twice; peer-disabled
				   covers a native control placed before the label. */
				"flex items-center gap-1.5 text-small font-medium text-foreground select-none has-disabled:cursor-not-allowed has-disabled:text-placeholder has-data-disabled:cursor-not-allowed has-data-disabled:text-placeholder peer-disabled:cursor-not-allowed peer-disabled:opacity-50",
				/* An icon in a label is sized to the text, not the control:
				   a 12px box, whose ink lands near the 13px medium type's
				   height, with a 1.5 stroke to match the medium weight (the
				   global icon stroke is 1.25), 6px from the text. A checkbox,
				   radio or switch in the label sits 8px from its neighbour
				   (the 6px gap plus 2px on the control only), so the icon
				   stays 6px from the text in every case. */
				"[&_svg:not([class*='size-'])]:size-3 [&_svg]:shrink-0 [&_svg]:[stroke-width:1.5] [&>[role=checkbox]:first-child]:me-0.5 [&>[role=radio]:first-child]:me-0.5 [&>[role=switch]:last-child]:ms-0.5",
				className,
			)}
			{...props}
		/>
	);
}

export { Label };
