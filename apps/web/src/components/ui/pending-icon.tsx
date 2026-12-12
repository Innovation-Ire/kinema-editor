import type { ReactNode } from "react";
import { PixelStatusGlyph } from "#/components/ui/pixel-status-glyph.tsx";
import { cn } from "#/lib/utils.ts";

/* An icon that a spinner stands in for while something is pending, with no
   flash either way. The icon stays on screen until --loading-reveal-delay,
   then the spinner takes its place in the same box (loading-conceal and
   loading-reveal, components.css). A pending state that ends inside the
   delay changes nothing, and the control is never left empty. */
export function PendingIcon({
	pending,
	icon,
	spinner,
	className,
}: {
	pending: boolean;
	icon: ReactNode;
	spinner?: ReactNode;
	className?: string;
}) {
	return (
		<span
			data-slot="pending-icon"
			className={cn("inline-grid shrink-0 place-items-center *:col-start-1 *:row-start-1", className)}
		>
			<span key="icon" className={cn("inline-flex", pending && "loading-conceal")}>
				{icon}
			</span>
			{pending ? (
				<span key="spinner" className="loading-reveal inline-flex">
					{spinner ?? <PixelStatusGlyph status="working" />}
				</span>
			) : null}
		</span>
	);
}
