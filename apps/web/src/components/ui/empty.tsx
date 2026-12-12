import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";

import { cardSurfaceVariants } from "#/components/ui/card-variants.ts";
import { cn } from "#/lib/utils.ts";

/* The one empty-state primitive. Compose the parts (Empty, EmptyMedia,
   EmptyHeader, EmptyTitle, EmptyDescription, EmptyContent) for a centred or
   page empty state, or use EmptyState for the settings-kit card row. */

function Empty({
	className,
	layout = "default",
	...props
}: React.ComponentProps<"div"> & {
	/* row: the settings-kit empty card — icon tile, text and action in one
	   left-aligned line (EmptyState). */
	layout?: "default" | "page" | "row";
}) {
	return (
		<div
			data-slot="empty"
			data-layout={layout}
			className={cn(
				"flex min-w-0 flex-1 flex-col items-center justify-center gap-6 rounded-lg border-dashed p-6 text-center text-balance md:p-12",
				layout === "page" && "mx-auto w-full max-w-[720px] flex-none justify-start pt-24 md:pt-32",
				layout === "row" &&
					"flex-none flex-row items-center justify-start gap-5 p-7 text-left text-pretty md:p-7 narrow:flex-col narrow:items-start",
				className,
			)}
			{...props}
		/>
	);
}

function EmptyHeader({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			data-slot="empty-header"
			className={cn("flex max-w-sm flex-col items-center gap-2 text-center", className)}
			{...props}
		/>
	);
}

const emptyMediaVariants = cva(
	"mb-2 flex shrink-0 items-center justify-center [&_svg]:pointer-events-none [&_svg]:shrink-0",
	{
		variants: {
			variant: {
				default: "bg-transparent",
				/* One 44px tile for every empty state, centred or row: the
				   recessed inset the fields and tracks use, the glyph in
				   secondary ink. `tile` drops the gap the centred stack adds. */
				icon: "size-11 rounded-control-lg bg-inset text-secondary-foreground shadow-(--shadow-inset) [&_svg:not([class*='size-'])]:size-5",
				tile: "mb-0 size-11 rounded-control-lg bg-inset text-secondary-foreground shadow-(--shadow-inset) [&_svg:not([class*='size-'])]:size-5",
			},
		},
		defaultVariants: {
			variant: "default",
		},
	},
);

function EmptyMedia({
	className,
	variant = "default",
	...props
}: React.ComponentProps<"div"> & VariantProps<typeof emptyMediaVariants>) {
	return (
		<div
			data-slot="empty-icon"
			data-variant={variant}
			className={cn(emptyMediaVariants({ variant, className }))}
			{...props}
		/>
	);
}

function EmptyTitle({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			data-slot="empty-title"
			className={cn(
				/* Empty-state titles are the large role, titles are semibold. */
				"text-large font-semibold text-foreground",
				className,
			)}
			{...props}
		/>
	);
}

function EmptyDescription({ className, ...props }: React.ComponentProps<"p">) {
	return (
		<div
			data-slot="empty-description"
			className={cn(
				"text-regular text-muted-foreground [&>a]:underline [&>a]:underline-offset-4 [&>a:hover]:text-primary",
				className,
			)}
			{...props}
		/>
	);
}

function EmptyContent({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			data-slot="empty-content"
			className={cn(
				"flex w-full max-w-sm min-w-0 flex-col items-center gap-4 text-regular text-balance",
				className,
			)}
			{...props}
		/>
	);
}

/* An empty section rendered as one card row (Paper "Flow 6 — Empty states &
   member view"): icon tile, title + one-line hint, optional action. `raised`
   is the empty list the viewer can fill; `outline` is the read-only
   explanation shown to someone who can't (e.g. "Managed by admins"). */
function EmptyState({
	icon,
	title,
	description,
	action,
	variant = "raised",
	className,
}: {
	icon: React.ReactNode;
	title: React.ReactNode;
	description?: React.ReactNode;
	action?: React.ReactNode;
	variant?: "raised" | "outline";
	className?: string;
}) {
	return (
		<Empty
			layout="row"
			className={cn(
				"w-full rounded-xl",
				variant === "raised"
					? cardSurfaceVariants({ variant: "panel" })
					: "border-0 hairline-inset inset-ring-border/60",
				className,
			)}
		>
			<EmptyMedia variant="tile">{icon}</EmptyMedia>
			<EmptyHeader className="max-w-none min-w-0 flex-1 items-start gap-0.75 text-left">
				<EmptyTitle>{title}</EmptyTitle>
				{description ? <EmptyDescription>{description}</EmptyDescription> : null}
			</EmptyHeader>
			{action ? <EmptyContent className="w-auto max-w-none shrink-0 flex-row">{action}</EmptyContent> : null}
		</Empty>
	);
}

export { Empty, EmptyHeader, EmptyTitle, EmptyDescription, EmptyContent, EmptyMedia, EmptyState };
