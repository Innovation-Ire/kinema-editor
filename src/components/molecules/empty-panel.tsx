import type { ReactNode } from "react";
import { UploadIcon } from "#/components/icons/icons.tsx";
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "#/components/ui/empty.tsx";

/* The empty state of a page's main region (principle 12): centred, 96px
   from the top, no border and no card. A 32px glyph in faint ink, one
   large line, one small sentence, and at most one action, which is never
   the header's primary (offer the alternative: drag and drop, the CLI).

   `drop` is the drop-target hint for a page that takes files anywhere: the
   upload glyph and "Drop footage anywhere on this page" unless the caller
   words it. A section with nothing in it is hidden, not given one of these
   (principle 9). */
export function EmptyPanel({
	icon,
	title,
	description,
	action,
	drop = false,
}: {
	icon?: ReactNode;
	title?: ReactNode;
	description?: ReactNode;
	action?: ReactNode;
	drop?: boolean;
}) {
	return (
		<Empty data-empty-panel className="flex-none justify-start gap-4 p-0 pt-24 md:p-0 md:pt-24">
			<EmptyHeader>
				<EmptyMedia className="text-faint-foreground [&_svg:not([class*='size-'])]:size-8">
					{icon ?? (drop ? <UploadIcon /> : null)}
				</EmptyMedia>
				<EmptyTitle>{title ?? (drop ? "Drop footage anywhere on this page" : null)}</EmptyTitle>
				{description ? (
					<EmptyDescription className="text-small text-muted-foreground">{description}</EmptyDescription>
				) : null}
			</EmptyHeader>
			{action ? <EmptyContent>{action}</EmptyContent> : null}
		</Empty>
	);
}
