import { type ReactNode, useId } from "react";
import { CaretRightIcon } from "#/components/icons/icons.tsx";
import { Button } from "#/components/ui/button.tsx";
import { cn } from "#/lib/utils.ts";

/* A folded part of a form (a key's scopes, its limits): one row naming it,
   with what it's set to on the right, that opens the controls under it.
   Folded parts keep a long dialog short, so its commit stays in view. */
export function Disclosure({
	label,
	summary,
	open,
	onOpenChange,
	children,
}: {
	label: string;
	/* What it's set to, in a few words: "Read-only, 4 scopes". */
	summary?: ReactNode;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	children: ReactNode;
}) {
	const regionId = useId();
	return (
		<div className="flex min-w-0 flex-col gap-3">
			<Button
				type="button"
				variant="ghost"
				size={null}
				aria-expanded={open}
				aria-controls={regionId}
				onClick={() => onOpenChange(!open)}
				className="-mx-2 h-9 min-w-0 justify-start gap-2 rounded-lg px-2 max-md:h-11"
			>
				<CaretRightIcon
					aria-hidden
					className={cn(
						"size-3.5 shrink-0 text-muted-foreground transition-transform duration-(--duration-fast) ease-out motion-reduce:transition-none",
						open && "rotate-90",
					)}
				/>
				<span className="shrink-0 text-regular font-medium text-foreground">{label}</span>
				{summary ? (
					<span className="ml-auto min-w-0 truncate text-small font-normal text-muted-foreground">
						{summary}
					</span>
				) : null}
			</Button>
			<div id={regionId} hidden={!open} className="flex min-w-0 flex-col gap-4">
				{children}
			</div>
		</div>
	);
}
