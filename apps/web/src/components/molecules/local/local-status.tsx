import { CheckIcon, CloudIcon, HardDrivesIcon } from "#/components/icons/icons.tsx";
import { cn } from "#/lib/utils.ts";

/* Where a desktop-local file stands against the cloud (feature-surfaces.md,
   Desktop “Local” section): only on this Mac, uploading to Kinema, or in
   Kinema. Two looks:

   - glyph: the 16px trailing mark on a sidebar row or a table row. Local
     only draws nothing (it's the normal case); uploading is a ring that
     fills with progress (or turns, when the CLI gives none); in Kinema is
     a check.
   - chip: the bottom-left chip on a card's thumbnail, with words: “Local
     only”, “Uploading 42%”, “In Kinema”.

   The ring's turn is the only motion, and reduced motion stops it (the
   label still says “Uploading”). */

export type LocalSyncState =
	| { kind: "local" }
	| { kind: "uploading"; progress: number | null }
	| { kind: "synced" }
	| { kind: "failed" };

export function localSyncLabel(state: LocalSyncState) {
	switch (state.kind) {
		case "local":
			return "Local only";
		case "uploading":
			return state.progress === null ? "Uploading" : `Uploading ${Math.round(state.progress * 100)}%`;
		case "synced":
			return "In Kinema";
		case "failed":
			return "Upload failed";
	}
}

function Ring({ progress }: { progress: number | null }) {
	const radius = 6;
	const circumference = 2 * Math.PI * radius;
	const shown = progress ?? 0.25;
	return (
		<svg
			viewBox="0 0 16 16"
			aria-hidden="true"
			className={cn("size-4 -rotate-90", progress === null && "motion-safe:animate-spin")}
		>
			<circle cx="8" cy="8" r={radius} fill="none" strokeWidth="2" className="stroke-current opacity-25" />
			<circle
				cx="8"
				cy="8"
				r={radius}
				fill="none"
				strokeWidth="2"
				strokeLinecap="round"
				className="stroke-current"
				strokeDasharray={circumference}
				strokeDashoffset={circumference * (1 - Math.min(1, Math.max(0, shown)))}
			/>
		</svg>
	);
}

export function LocalStatusGlyph({
	state,
	look = "glyph",
	className,
}: {
	state: LocalSyncState;
	look?: "glyph" | "chip";
	className?: string;
}) {
	const label = localSyncLabel(state);
	if (look === "chip") {
		return (
			<span
				className={cn(
					"inline-flex h-5 items-center gap-1 rounded-xs bg-black/60 px-1.5 text-micro text-white [&_svg]:size-3",
					className,
				)}
			>
				{state.kind === "local" ? <HardDrivesIcon aria-hidden /> : null}
				{state.kind === "uploading" ? <Ring progress={state.progress} /> : null}
				{state.kind === "synced" ? <CloudIcon aria-hidden /> : null}
				<span className="tabular-nums">{label}</span>
			</span>
		);
	}
	if (state.kind === "local") return null;
	return (
		<span
			role="img"
			aria-label={label}
			title={label}
			className={cn(
				"inline-flex size-4 shrink-0 items-center justify-center",
				state.kind === "synced" && "text-status-ready-ink",
				state.kind === "uploading" && "text-muted-foreground",
				state.kind === "failed" && "text-destructive-ink",
				className,
			)}
		>
			{state.kind === "uploading" ? <Ring progress={state.progress} /> : null}
			{state.kind === "synced" ? <CheckIcon className="size-3.5" /> : null}
			{state.kind === "failed" ? <span className="size-1.5 rounded-full bg-current" /> : null}
		</span>
	);
}
