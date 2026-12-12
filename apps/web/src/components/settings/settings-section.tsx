import type { ReactNode } from "react";
import { SectionHeader } from "#/components/kit/section-header.tsx";

/* A settings section: its heading (and one line) over its list. */
export function Section({
	title,
	description,
	action,
	children,
}: {
	title: ReactNode;
	description?: ReactNode;
	action?: ReactNode;
	children: ReactNode;
}) {
	return (
		<section className="flex min-w-0 flex-col gap-3">
			<SectionHeader title={title} description={description} action={action} />
			{children}
		</section>
	);
}
