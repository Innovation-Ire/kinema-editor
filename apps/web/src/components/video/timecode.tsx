import { cn } from "#/lib/utils.ts";
import { timecodeParts } from "#shared/timecode.ts";

/* A timecode as text: `mm:ss:ff`, or `hh:mm:ss:ff` on an hour-long video.
   The frames are dimmed so "00:31:00" reads as 31 seconds and 0 frames,
   not 31 minutes. The text itself is the plain timecode (copy, screen
   readers). */
export function Timecode({
	seconds,
	frameRate,
	withHours,
	className,
}: {
	seconds: number;
	frameRate: number | null;
	withHours: boolean;
	className?: string;
}) {
	const { clock, frames } = timecodeParts(seconds, frameRate, withHours);
	return (
		<span className={cn("font-mono tabular-nums", className)}>
			{clock}
			<span className="opacity-55">:{frames}</span>
		</span>
	);
}
