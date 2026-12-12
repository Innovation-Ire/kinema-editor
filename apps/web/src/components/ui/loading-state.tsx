import { PixelStatusGlyph } from "#/components/ui/pixel-status-glyph.tsx";
import { cn } from "#/lib/utils.ts";
import "./loading-state.css";

/* Hidden for the first --loading-reveal-delay (loading-reveal,
   components.css), so a load that settles inside it shows nothing. Kinema shows the
   working glyph here, the one
   pending glyph (docs/design/tokens.md, "Loading indicators"). */
export function LoadingState({
	label = "Loading",
	showLabel = false,
	className,
}: {
	label?: string;
	showLabel?: boolean;
	className?: string;
}) {
	return (
		<output
			aria-label={label}
			aria-live="polite"
			className={cn(
				"kinema-loading loading-reveal flex min-h-0 flex-1 flex-col items-center justify-center gap-5 p-6 text-mini",
				className,
			)}
		>
			<PixelStatusGlyph status="working" size={24} />
			{showLabel ? <span>{label}</span> : null}
		</output>
	);
}
