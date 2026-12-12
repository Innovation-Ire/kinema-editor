import type { ReactNode } from "react";
import { SectionHeader } from "#/components/kit/section-header.tsx";

/* The kitchen's specimen frame: a titled section, and a labelled row of
   examples. Every specimens-*.tsx file builds on these. */
export function Specimen({
	title,
	description,
	children,
}: {
	title: string;
	description?: string;
	children: ReactNode;
}) {
	return (
		<section className="flex flex-col gap-4">
			<SectionHeader title={title} description={description} />
			{children}
		</section>
	);
}

export function Row({ label, children }: { label?: string; children: ReactNode }) {
	return (
		<div className="flex flex-col gap-2">
			{label ? <span className="text-mini text-muted-foreground">{label}</span> : null}
			<div className="flex flex-wrap items-center gap-3">{children}</div>
		</div>
	);
}
