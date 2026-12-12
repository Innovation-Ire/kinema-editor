import type { ReactNode } from "react";
import { cn } from "#/lib/utils.ts";

/* Key-value details (a video's Info tab, a webhook's endpoint, the API
   reference). Rows are 32px with 4px between them and no borders: the
   label in muted small text in a 120px column, the value right-aligned,
   in mono micro for codes, ids and timecodes. A row may end in one small
   action (a copy key). Replaces the bordered details tables. */
export type Property = {
	label: string;
	value: ReactNode;
	mono?: boolean;
	action?: ReactNode;
};

export function PropertyList({ items, className }: { items: readonly Property[]; className?: string }) {
	return (
		<dl className={cn("flex flex-col gap-1", className)}>
			{items.map((item) => (
				<div key={item.label} className="flex h-8 min-w-0 items-center gap-3">
					<dt className="w-30 shrink-0 truncate text-small text-muted-foreground">{item.label}</dt>
					<dd
						className={cn(
							"min-w-0 flex-1 truncate text-right text-foreground tabular-nums",
							item.mono ? "font-mono text-mini" : "text-small",
						)}
					>
						{item.value}
					</dd>
					{item.action ? <dd className="flex shrink-0 items-center">{item.action}</dd> : null}
				</div>
			))}
		</dl>
	);
}
