import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import type * as React from "react";
import { cn } from "#/lib/utils.ts";

function Breadcrumb(props: React.ComponentProps<"nav">) {
	return <nav aria-label="Breadcrumb" data-slot="breadcrumb" {...props} />;
}

function BreadcrumbList({ className, ...props }: React.ComponentProps<"ol">) {
	return (
		<ol
			data-slot="breadcrumb-list"
			className={cn("text-muted-foreground flex min-w-0 items-center gap-2 text-regular", className)}
			{...props}
		/>
	);
}

function BreadcrumbItem({ className, ...props }: React.ComponentProps<"li">) {
	return (
		<li
			data-slot="breadcrumb-item"
			className={cn("inline-flex min-w-0 items-center gap-1", className)}
			{...props}
		/>
	);
}

function BreadcrumbLink({ className, render, ...props }: useRender.ComponentProps<"a">) {
	return useRender({
		defaultTagName: "a",
		props: mergeProps<"a">({ className: cn("hover:text-foreground transition-colors", className) }, props),
		render,
		state: { slot: "breadcrumb-link" },
	});
}

/* BreadcrumbLink's look on a native <button type="button">, for a crumb
   that is an action rather than an href: "Threads" going back in history,
   "Automations" closing the editor. */
function BreadcrumbButton({ className, render, ...props }: useRender.ComponentProps<"button">) {
	return useRender({
		defaultTagName: "button",
		props: mergeProps<"button">(
			{
				type: "button",
				className: cn(
					"rounded-sm hover:text-foreground transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring disabled:pointer-events-none disabled:opacity-50",
					className,
				),
			},
			props,
		),
		render,
		state: { slot: "breadcrumb-button" },
	});
}

function BreadcrumbPage({ className, ...props }: React.ComponentProps<"span">) {
	return (
		<span
			data-slot="breadcrumb-page"
			aria-current="page"
			className={cn("text-foreground truncate font-normal", className)}
			{...props}
		/>
	);
}

/* The separator steps down to the faint ink, a notch under the muted
   links, so the links read as the targets and the slashes as structure. */
function BreadcrumbSeparator({ children, className, ...props }: React.ComponentProps<"li">) {
	return (
		<li
			data-slot="breadcrumb-separator"
			role="presentation"
			aria-hidden="true"
			className={cn("text-faint-foreground", className)}
			{...props}
		>
			{children ?? "/"}
		</li>
	);
}

export {
	Breadcrumb,
	BreadcrumbList,
	BreadcrumbItem,
	BreadcrumbLink,
	BreadcrumbButton,
	BreadcrumbPage,
	BreadcrumbSeparator,
};
