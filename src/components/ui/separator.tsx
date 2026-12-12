import { Separator as SeparatorPrimitive } from "@base-ui/react/separator";
import type * as React from "react";

import { cn } from "#/lib/utils.ts";

/* Sheet embossed hairline: the divider ink (--panel-hairline) at the
   hairline width, with a 0.5px white shadow below. */
function Separator({
	className,
	orientation = "horizontal",
	...props
}: React.ComponentProps<typeof SeparatorPrimitive>) {
	return (
		<SeparatorPrimitive
			data-slot="separator"
			orientation={orientation}
			className={cn(
				"shrink-0 bg-panel-hairline",
				orientation === "horizontal"
					? "h-(--hairline-width) w-full shadow-(--shadow-separator-y)"
					: "h-full w-(--hairline-width) shadow-(--shadow-separator-x)",
				className,
			)}
			{...props}
		/>
	);
}

export { Separator };
