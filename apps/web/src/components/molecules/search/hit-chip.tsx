import { Link } from "@tanstack/react-router";
import { Fragment } from "react";
import { cn } from "#/lib/utils.ts";
import { timecodeParts } from "#shared/timecode.ts";

/* One timed hit inside a search result: "01:12 · Speech · “…roll the drone…”".
   It is a link to the video at that moment. The timecode is mono, the kind
   word muted, and the snippet carries the match in font-medium.

   28px tall on the control fill, 8px radius, text-mini; the snippet
   truncates at 320px. It sits above its row's own link (relative z-10),
   so a click lands on the chip, not the row. */

export type HitKind = "picture" | "speech" | "comment" | "tag" | "person";

export const HIT_KIND_LABELS: Record<HitKind, string> = {
	picture: "Picture",
	speech: "Speech",
	comment: "Comment",
	tag: "Tag",
	person: "Person",
};

export type Hit = {
	/* Unique within its row. */
	id: string;
	kind: HitKind;
	/* Seconds into the video, and the end of a ranged hit. */
	t: number;
	end: number | null;
	snippet: string | null;
	href: string;
};

/* "01:12" (or "1:02:03"). */
export function hitClock(t: number) {
	return timecodeParts(t, null).clock;
}

export function HitChip({ hit, query, className }: { hit: Hit; query: string; className?: string }) {
	const clock = hitClock(hit.t);
	const label = HIT_KIND_LABELS[hit.kind];
	return (
		<Link
			to={hit.href}
			data-hit-chip
			data-touch-target="y"
			aria-label={`${label} at ${clock}${hit.snippet ? `: ${hit.snippet}` : ""}`}
			className={cn(
				"relative z-10 inline-flex h-7 max-w-80 min-w-0 shrink-0 items-center gap-1.5 rounded-md bg-control px-2 text-mini text-secondary-foreground transition-colors duration-(--duration-fast) ease-out hover:bg-chip-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring",
				className,
			)}
		>
			<span className="shrink-0 font-mono text-foreground tabular-nums">{clock}</span>
			<span aria-hidden className="shrink-0 text-faint-foreground">
				·
			</span>
			<span className="shrink-0 text-muted-foreground">{label}</span>
			{hit.snippet ? (
				<>
					<span aria-hidden className="shrink-0 text-faint-foreground">
						·
					</span>
					<span className="min-w-0 truncate">
						“<Highlight text={hit.snippet} query={query} />”
					</span>
				</>
			) : null}
		</Link>
	);
}

/* The text with every case-insensitive occurrence of `query` in
   font-medium foreground ink. */
export function Highlight({ text, query }: { text: string; query: string }) {
	const needle = query.trim().toLowerCase();
	if (!needle) return <>{text}</>;
	const parts: { text: string; match: boolean; at: number }[] = [];
	const haystack = text.toLowerCase();
	let from = 0;
	for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, from)) {
		if (at > from) parts.push({ text: text.slice(from, at), match: false, at: from });
		parts.push({ text: text.slice(at, at + needle.length), match: true, at });
		from = at + needle.length;
	}
	if (from < text.length) parts.push({ text: text.slice(from), match: false, at: from });
	return (
		<>
			{parts.map((part) =>
				part.match ? (
					<span key={part.at} className="font-medium text-foreground">
						{part.text}
					</span>
				) : (
					<Fragment key={part.at}>{part.text}</Fragment>
				),
			)}
		</>
	);
}
