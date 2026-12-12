import { Meter, MeterLegend } from "#/components/kit/meter.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { formatBytes } from "#/lib/upload/format.ts";

/* The storage headline: the total in text-title1 (the one title1 in the app) and
   the monthly cost in text-title2 on one baseline, then a Meter whose two
   fills are Standard and Infrequent Access, its legend, and one muted line
   for what isn't a tier (review copies, jobs running). Sizes are decimal
   (1 GB = 10^9 bytes), as the bill counts them. */

const USD = new Intl.NumberFormat(undefined, {
	style: "currency",
	currency: "USD",
	currencyDisplay: "narrowSymbol",
});

export function formatMonthly(dollars: number) {
	return `${USD.format(dollars)} / month`;
}

export function StorageSummary({
	totalBytes,
	standardBytes,
	infrequentAccessBytes,
	monthlyCost,
	note,
}: {
	totalBytes: number;
	standardBytes: number;
	infrequentAccessBytes: number;
	monthlyCost: number;
	/* One muted line under the legend: "Review copies 0.3 TB · 2 moves running". */
	note?: string | null;
}) {
	return (
		<div data-storage-summary className="flex flex-col gap-3">
			<div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
				<p className="text-title1 font-semibold text-foreground tabular-nums">{formatBytes(totalBytes)}</p>
				<p className="text-title2 text-muted-foreground tabular-nums">{formatMonthly(monthlyCost)}</p>
			</div>
			<Meter
				value={standardBytes}
				secondary={infrequentAccessBytes}
				max={Math.max(totalBytes, standardBytes + infrequentAccessBytes)}
				label="Storage by class"
			/>
			<MeterLegend
				items={[
					{ kind: "used", label: `Standard ${formatBytes(standardBytes)}` },
					{ kind: "held", label: `Infrequent Access ${formatBytes(infrequentAccessBytes)}` },
				]}
			/>
			{note ? <p className="text-mini text-muted-foreground tabular-nums">{note}</p> : null}
		</div>
	);
}

/* The summary's loading state, in its exact geometry. */
export function StorageSummarySkeleton() {
	return (
		<div aria-hidden className="flex flex-col gap-3">
			<div className="flex items-baseline justify-between">
				<Skeleton className="h-8 w-36 rounded-sm" />
				<Skeleton className="h-6 w-28 rounded-sm" />
			</div>
			<Skeleton className="h-1.5 w-full rounded-full" />
			<Skeleton className="h-3 w-64 rounded-sm" />
		</div>
	);
}
