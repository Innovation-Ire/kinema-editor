import type { ReactNode } from "react";

import { cardSurfaceVariants } from "#/components/ui/card-variants.ts";
import { cn } from "#/lib/utils.ts";
import { SectionHeader } from "./section-header.tsx";

/* The last section of a detail page (Paper "Service account — Redesign"):
   irreversible or disruptive actions, each a row with its consequence spelled
   out and its own button. The card is CardList's own (panel surface,
   elevation 1, the same faint dividers), so it sits in a settings page as
   one of its cards; the red lives on its hairline edge and the delete-class
   button (Button variant="destructive"). The confirm dialog's commit
   carries the deeper destructive tint. */
export function DangerZone({
	title = "Danger zone",
	description,
	className,
	children,
}: {
	title?: ReactNode;
	description?: ReactNode;
	className?: string;
	children: ReactNode;
}) {
	return (
		<section data-slot="danger-zone" className={cn("flex w-full flex-col gap-4", className)}>
			<SectionHeader title={title} description={description} />
			<div
				className={cn(
					cardSurfaceVariants({ variant: "panel" }),
					"flex flex-col divide-y divide-border/40 overflow-clip hairline ring-destructive/30",
				)}
			>
				{children}
			</div>
		</section>
	);
}

export function DangerZoneRow({
	title,
	description,
	action,
}: {
	title: ReactNode;
	description: ReactNode;
	action: ReactNode;
}) {
	return (
		<div
			data-slot="danger-zone-row"
			className="flex items-center justify-between gap-6 px-5 py-4 narrow:flex-col narrow:items-start narrow:gap-3 max-md:px-3.5"
		>
			<div className="flex min-w-0 flex-col gap-0.5">
				<div className="text-regular font-medium text-foreground">{title}</div>
				<div className="text-small text-muted-foreground">{description}</div>
			</div>
			<div className="flex shrink-0 items-center gap-toolbar narrow:w-full">{action}</div>
		</div>
	);
}
