import type { ReactNode } from "react";

import { cn } from "#/lib/utils.ts";

/* A native <meter> carries the value for assistive tech; the drawn bar is
   decorative, on Progress's (and the slider's) recessed track: 6px, round
   ends, bg-inset with the inset shadow; segments are 6px cells of it. Usage bar from the Members (seats) and Billing (credits) redesigns. Two
   stacked quantities share one track: `value` (used — solid ink) and
   `secondary` (reserved — ink at 35%: pending invitations, credits held by
   running agents). With `segments` the bar breaks into that many discrete
   cells, one per seat. A value past `max` ("7 of 5 seats") fills the bar in
   the destructive hue and sets data-over; the <meter> still reports the real
   value against `high`, and callers keep printing the count, so the overage
   is never carried by colour alone. */
export function Meter({
	value,
	max,
	secondary = 0,
	segments,
	label,
	className,
}: {
	value: number;
	max: number;
	secondary?: number;
	/* Render N discrete cells instead of a continuous bar. */
	segments?: number;
	/* Accessible name ("Seats used"). */
	label: string;
	className?: string;
}) {
	const safeMax = max > 0 ? max : 1;
	const over = max > 0 && Number.isFinite(value) && value > safeMax;
	const used = clamp(value, 0, safeMax);
	const held = clamp(secondary, 0, safeMax - used);
	const reported = over ? value : used;

	if (segments !== undefined && segments > 0) {
		const perCell = safeMax / segments;
		return (
			<div data-slot="meter" data-over={over || undefined} className={cn("flex w-full gap-1", className)}>
				<meter
					className="sr-only"
					aria-label={label}
					min={0}
					max={over ? value : safeMax}
					high={safeMax}
					value={reported}
				/>
				{Array.from({ length: segments }, (_, index) => {
					const cellEnd = (index + 1) * perCell;
					return {
						id: `cell-${index + 1}`,
						state: cellEnd <= used + 1e-9 ? "used" : cellEnd <= used + held + 1e-9 ? "held" : "free",
					};
				}).map((cell) => (
					<div
						aria-hidden
						key={cell.id}
						data-state={cell.state}
						className={cn(
							"h-1.5 flex-1 rounded-full",
							cell.state === "used" && (over ? "bg-destructive" : "bg-foreground"),
							cell.state === "held" && "bg-foreground/35",
							cell.state === "free" && "bg-inset shadow-(--shadow-inset)",
						)}
					/>
				))}
			</div>
		);
	}

	return (
		<div
			data-slot="meter"
			data-over={over || undefined}
			className={cn(
				"flex h-1.5 w-full overflow-clip rounded-full bg-inset shadow-(--shadow-inset)",
				className,
			)}
		>
			<meter
				className="sr-only"
				aria-label={label}
				min={0}
				max={over ? value : safeMax}
				high={safeMax}
				value={reported}
			/>
			<div
				aria-hidden
				className={cn("h-full", over ? "bg-destructive" : "bg-foreground")}
				style={{ width: `${(used / safeMax) * 100}%` }}
			/>
			{held > 0 ? (
				<div
					aria-hidden
					className="h-full bg-foreground/35"
					style={{ width: `${(held / safeMax) * 100}%` }}
				/>
			) : null}
		</div>
	);
}

/* Key under a meter: a swatch per quantity. */
export function MeterLegend({
	items,
	className,
}: {
	/* One entry per kind. `over` keys the destructive fill of a meter past
	   its limit. */
	items: ReadonlyArray<{ label: ReactNode; kind: "used" | "held" | "over" }>;
	className?: string;
}) {
	return (
		<div
			data-slot="meter-legend"
			className={cn(
				"flex flex-wrap items-center gap-x-4.5 gap-y-1 text-mini text-muted-foreground tabular-nums",
				className,
			)}
		>
			{items.map((item) => (
				<span key={item.kind} className="flex items-center gap-1.5">
					<span
						aria-hidden
						className={cn(
							"size-2 shrink-0 rounded-(--corner-radius-micro)",
							item.kind === "used" && "bg-foreground",
							item.kind === "held" && "bg-foreground/35",
							item.kind === "over" && "bg-destructive",
						)}
					/>
					{item.label}
				</span>
			))}
		</div>
	);
}

function clamp(value: number, min: number, max: number) {
	if (!Number.isFinite(value)) return min;
	return Math.min(Math.max(value, min), max);
}
