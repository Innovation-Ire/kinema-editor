"use client";

import { Tooltip as TooltipPrimitive } from "@base-ui/react/tooltip";
import type * as React from "react";

/* Its own module because the app root renders it on every load: a module
   the entry imports takes everything it imports into the entry's chunks,
   so living in tooltip.tsx carried the tooltip popup, positioner and
   floating-ui code into startup for a provider that renders none of it. */
export function TooltipProvider({
	delay = 500,
	closeDelay = 0,
	...props
}: React.ComponentProps<typeof TooltipPrimitive.Provider>) {
	return (
		<TooltipPrimitive.Provider
			data-slot="tooltip-provider"
			delay={delay}
			closeDelay={closeDelay}
			{...props}
		/>
	);
}
