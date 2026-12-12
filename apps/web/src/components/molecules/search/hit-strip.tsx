import { cn } from "#/lib/utils.ts";
import type { Hit, HitKind } from "./hit-chip.tsx";

/* A 4px timeline of the whole video with a tick where each hit is:
   it says at a glance whether
   the matches cluster or spread. Ranged hits draw their span, the rest a
   2px tick. Ticks take the chart hue of their kind; the chips beside it
   name the kinds in words, so colour is never the only cue. Decorative to
   assistive tech: the chips carry the same hits. With no known duration
   it draws nothing. */

const KIND_FILL: Record<HitKind, string> = {
	picture: "bg-chart-1",
	speech: "bg-chart-2",
	comment: "bg-chart-3",
	tag: "bg-chart-4",
	person: "bg-chart-4",
};

export function HitStrip({
	duration,
	hits,
	className,
}: {
	duration: number | null;
	hits: readonly Pick<Hit, "id" | "kind" | "t" | "end">[];
	className?: string;
}) {
	if (!duration || duration <= 0) return null;
	return (
		<div
			aria-hidden
			data-hit-strip
			className={cn("relative h-1 w-full overflow-clip rounded-full bg-muted", className)}
		>
			{hits.map((hit) => {
				const start = Math.min(Math.max(hit.t / duration, 0), 1);
				const span = hit.end !== null ? Math.max(hit.end - hit.t, 0) / duration : 0;
				return (
					<span
						key={hit.id}
						className={cn("absolute inset-y-0 min-w-0.5 rounded-full", KIND_FILL[hit.kind])}
						style={{ left: `${start * 100}%`, width: `${Math.min(span, 1 - start) * 100}%` }}
					/>
				);
			})}
		</div>
	);
}
