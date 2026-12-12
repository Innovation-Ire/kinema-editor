import type { VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "#/lib/utils.ts";
import { cardSurfaceVariants } from "./card-variants.ts";

function Card({
	className,
	variant = "default",
	...props
}: React.ComponentProps<"div"> & VariantProps<typeof cardSurfaceVariants>) {
	return (
		<div
			data-slot="card"
			data-variant={variant}
			className={cn(
				"flex flex-col gap-2 p-3 text-card-foreground",
				cardSurfaceVariants({ variant }),
				className,
			)}
			{...props}
		/>
	);
}

function CardHeader({ className, ...props }: React.ComponentProps<"div">) {
	return <div data-slot="card-header" className={cn("flex flex-col gap-1", className)} {...props} />;
}

/* The title is set apart from the description by weight, not size. */
function CardTitle({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			data-slot="card-title"
			className={cn("text-regular font-medium text-foreground", className)}
			{...props}
		/>
	);
}

function CardDescription({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			data-slot="card-description"
			className={cn("text-regular text-muted-foreground", className)}
			{...props}
		/>
	);
}

function CardContent({ className, ...props }: React.ComponentProps<"div">) {
	return <div data-slot="card-content" className={cn("min-w-0", className)} {...props} />;
}

/* Footer keys sit in the card's bottom corners, so the footer publishes
   the concentric radius for the default p-3 card: 18 − 12 = 6px
   (--corner-child-radius, which Button reads). A card with other padding
   sets its own value, or `[--corner-child-radius:initial]` to keep each
   key's rung radius when the inset is as large as the corner. */
function CardFooter({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			data-slot="card-footer"
			className={cn(
				"flex items-center gap-2 [--corner-child-radius:calc(var(--radius-xl)-var(--spacing)*3)]",
				className,
			)}
			{...props}
		/>
	);
}

export { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter };
