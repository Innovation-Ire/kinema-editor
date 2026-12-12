import { type ReactNode, useSyncExternalStore } from "react";
import { CaretDownIcon, CaretRightIcon, PlusIcon } from "#/components/icons/icons.tsx";
import { SIDEBAR_HEADING } from "#/components/shell/sidebar-chrome.ts";
import { Button } from "#/components/ui/button.tsx";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import { cn } from "#/lib/utils.ts";

/* A titled, collapsible group of sidebar rows (Folders, Collections,
   Local). The heading is 32px, text-mini medium in muted ink; clicking it
   folds the section (remembered per section in local storage). An
   optional + key (icon-2xs) shows on hover or focus. In the 47px rail the
   heading hides and the rows render as their glyphs.

   `headingProps` reach the heading row itself, so a section can make its
   heading a drop target (Folders: drop to move to the top level). */
export function SidebarSection({
	id,
	title,
	collapsed = false,
	add,
	headingProps,
	children,
}: {
	/* Stable key for the remembered open state: "folders". */
	id: string;
	title: string;
	/* The sidebar is the rail. */
	collapsed?: boolean;
	add?: { label: string; shortcut?: string; onClick: () => void };
	headingProps?: React.HTMLAttributes<HTMLDivElement> & {
		[key: `data-${string}`]: string | boolean | undefined;
	};
	children: ReactNode;
}) {
	const [open, setOpen] = useSectionOpen(id);
	const regionId = `sidebar-section-${id}`;
	if (collapsed) return <div className="flex flex-col">{children}</div>;
	return (
		<section aria-label={title} className="flex flex-col">
			<div {...headingProps} className={cn(SIDEBAR_HEADING, "group/section", headingProps?.className)}>
				<Button
					variant="ghost"
					size={null}
					aria-expanded={open}
					aria-controls={regionId}
					onClick={() => setOpen(!open)}
					className="-ml-1 h-7 max-md:h-11 min-w-0 flex-1 justify-start gap-1 rounded-sm px-1 text-mini font-medium text-muted-foreground hover:bg-transparent hover:text-foreground"
				>
					<span className="truncate">{title}</span>
					{open ? (
						<CaretDownIcon className="size-3 opacity-0 group-hover/section:opacity-100 group-focus-within/section:opacity-100" />
					) : (
						<CaretRightIcon className="size-3" />
					)}
				</Button>
				{add ? (
					<KeyTooltip label={add.label} shortcut={add.shortcut} side="right">
						<Button
							variant="ghost"
							size="icon-2xs"
							aria-label={add.label}
							onClick={add.onClick}
							className="max-md:size-11 text-muted-foreground opacity-0 group-hover/section:opacity-100 group-focus-within/section:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
						>
							<PlusIcon />
						</Button>
					</KeyTooltip>
				) : null}
			</div>
			<div id={regionId} hidden={!open} className="flex flex-col">
				{children}
			</div>
		</section>
	);
}

const STORAGE_PREFIX = "kinema.sidebar.section.";
const listeners = new Set<() => void>();

function useSectionOpen(id: string): [boolean, (open: boolean) => void] {
	const closed = useSyncExternalStore(
		(onChange) => {
			listeners.add(onChange);
			return () => listeners.delete(onChange);
		},
		() => {
			try {
				return window.localStorage.getItem(STORAGE_PREFIX + id) === "closed";
			} catch {
				return false;
			}
		},
		() => false,
	);
	const set = (open: boolean) => {
		try {
			if (open) window.localStorage.removeItem(STORAGE_PREFIX + id);
			else window.localStorage.setItem(STORAGE_PREFIX + id, "closed");
		} catch {
			/* Private mode: lasts until reload. */
		}
		for (const listener of listeners) listener();
	};
	return [!closed, set];
}
