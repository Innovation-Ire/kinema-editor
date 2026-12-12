import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import type * as React from "react";

import { cn } from "#/lib/utils.ts";

/* TabBarItem: one destination in the phone tab bar (Paper "Mobile · App —
   Threads"): a 22px glyph over a text-mini label in a 50px column. The
   active tab is foreground ink with the filled glyph and a semibold label;
   the rest are muted with the regular outline glyph. A <button> by
   default (More, an unavailable tab); `render={<Link to="…" />}` for a
   route, with aria-current on the active one. */
function TabBarItem({
	active,
	icon: Icon,
	label,
	className,
	render,
	...props
}: useRender.ComponentProps<"button"> & {
	active: boolean;
	icon: React.ComponentType<{
		className?: string;
		weight?: "regular" | "fill";
		"aria-hidden"?: boolean;
	}>;
	label: string;
}) {
	return useRender({
		defaultTagName: "button",
		render,
		props: mergeProps<"button">(
			{
				type: render ? undefined : "button",
				"data-slot": "tab-bar-item",
				"data-active": active ? "" : undefined,
				className: cn(
					"flex h-[50px] min-w-16 flex-col items-center gap-0.75 rounded-control-sm pt-1.5 text-mini focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring disabled:opacity-40 max-[359px]:text-micro",
					active ? "text-foreground" : "text-muted-foreground",
					className,
				),
				children: (
					<>
						<Icon aria-hidden weight={active ? "fill" : "regular"} className="size-[22px] shrink-0" />
						<span className={active ? "font-semibold" : "font-medium"}>{label}</span>
					</>
				),
			} as React.ComponentProps<"button">,
			props,
		),
	});
}

export { TabBarItem };
