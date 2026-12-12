import { cardSurfaceVariants } from "#/components/ui/card-variants.ts";
import { cn } from "#/lib/utils.ts";

/* The one skeleton. `recess` (default) is a flat muted fill with a faint
   pressed-in shadow, for lines, tiles and avatars. `card` is a whole panel
   card placeholder (the admin and platform overview tiles), the shared
   --card-panel surface pulsing in place, so pages stop defining their own
   SkeletonBlock. Like every loading indicator it reveals only after
   --loading-reveal-delay (loading-reveal, components.css), so a fast load
   never flashes it. */
function Skeleton({
	className,
	variant = "recess",
	...props
}: React.ComponentProps<"div"> & { variant?: "recess" | "card" }) {
	return (
		<div
			data-slot="skeleton"
			data-variant={variant}
			aria-hidden={variant === "card" ? true : undefined}
			className={cn(
				variant === "card"
					? cardSurfaceVariants({ variant: "panel" })
					: "rounded-lg bg-muted shadow-(--shadow-recess)",
				"loading-reveal animate-pulse motion-reduce:animate-none",
				className,
			)}
			{...props}
		/>
	);
}

export { Skeleton };
