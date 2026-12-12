import { useSyncExternalStore } from "react";
import { CaretDownIcon, RowsIcon, SquaresFourIcon } from "#/components/icons/icons.tsx";
import { Button } from "#/components/ui/button.tsx";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuTrigger,
} from "#/components/ui/dropdown-menu.tsx";
import { ToggleGroup, ToggleGroupItem } from "#/components/ui/toggle-group.tsx";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import { formatShortcut, useShortcuts } from "#/lib/shortcuts.ts";

/* How a list is looked at: the right end of a PageToolbar. Both remember
   their choice per page kind ("folder", "collection", "search") in local
   storage, through useViewPreference. */

export type SortKey = "newest" | "oldest" | "name" | "length" | "size";
export type ViewMode = "grid" | "list";

export const SORT_LABELS: Record<SortKey, string> = {
	newest: "Newest",
	oldest: "Oldest",
	name: "Name",
	length: "Length",
	size: "Size",
};

const STORAGE_PREFIX = "kinema.view.";
const listeners = new Set<() => void>();

function readPreference(key: string): string | null {
	try {
		return window.localStorage.getItem(STORAGE_PREFIX + key);
	} catch {
		return null;
	}
}

function subscribe(onChange: () => void) {
	listeners.add(onChange);
	return () => listeners.delete(onChange);
}

/* A per-page-kind choice ("folder.sort" → "name"), kept in local storage
   and shared live between every control that reads it. */
export function useViewPreference<Value extends string>(
	key: string,
	fallback: Value,
	allowed: readonly Value[],
): [Value, (next: Value) => void] {
	const stored = useSyncExternalStore(
		subscribe,
		() => readPreference(key),
		() => null,
	);
	const value = stored && (allowed as readonly string[]).includes(stored) ? (stored as Value) : fallback;
	const set = (next: Value) => {
		try {
			window.localStorage.setItem(STORAGE_PREFIX + key, next);
		} catch {
			/* Private mode: the choice lasts until reload. */
		}
		for (const listener of listeners) listener();
	};
	return [value, set];
}

/* A ghost xs key, "Newest ▾", opening the sort choices. */
export function SortMenu({
	value,
	onChange,
	options = ["newest", "oldest", "name", "length", "size"],
}: {
	value: SortKey;
	onChange: (next: SortKey) => void;
	options?: readonly SortKey[];
}) {
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={<Button variant="ghost" size="xs" aria-label={`Sort: ${SORT_LABELS[value]}`} />}
			>
				{SORT_LABELS[value]}
				<CaretDownIcon className="size-3 text-muted-foreground" />
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="min-w-40">
				<DropdownMenuRadioGroup value={value} onValueChange={(next) => onChange(next as SortKey)}>
					{options.map((option) => (
						<DropdownMenuRadioItem key={option} value={option}>
							{SORT_LABELS[option]}
						</DropdownMenuRadioItem>
					))}
				</DropdownMenuRadioGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/* Grid or list, as an icon-only segmented pair; ⇧G and ⇧L switch it while
   it's on screen. */
export function ViewToggle({ value, onChange }: { value: ViewMode; onChange: (next: ViewMode) => void }) {
	useShortcuts([
		{ id: "view.grid", label: "Grid view", keys: "Shift+G", group: "Lists", run: () => onChange("grid") },
		{ id: "view.list", label: "List view", keys: "Shift+L", group: "Lists", run: () => onChange("list") },
	]);
	return (
		<ToggleGroup<ViewMode>
			size="md"
			aria-label="View"
			value={[value]}
			onValueChange={(next) => {
				const picked = next[0];
				if (picked) onChange(picked);
			}}
		>
			<KeyTooltip label="Grid" shortcut={formatShortcut("Shift+G")} side="bottom">
				<ToggleGroupItem<ViewMode> value="grid" aria-label="Grid" className="px-2">
					<SquaresFourIcon />
				</ToggleGroupItem>
			</KeyTooltip>
			<KeyTooltip label="List" shortcut={formatShortcut("Shift+L")} side="bottom">
				<ToggleGroupItem<ViewMode> value="list" aria-label="List" className="px-2">
					<RowsIcon />
				</ToggleGroupItem>
			</KeyTooltip>
		</ToggleGroup>
	);
}
