import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { IconWeightContext } from "#/components/icons/icons.tsx";
import { DropdownMenuItem, DropdownMenuSeparator } from "#/components/ui/dropdown-menu.tsx";
import { ShortcutKeys } from "#/components/ui/kbd.tsx";
import { shortcutKeycaps } from "#/lib/shortcuts.ts";

/* A menu described as data, so molecules that own a ⋯ menu (PageHeader,
   the collapsed crumbs, cards and rows) take a list rather than JSX and
   every such menu draws its rows, links, shortcuts and separators the same
   way. A row is an action (`onSelect`) or a link (`to`). */
export type MenuItem =
	| {
			kind?: "item";
			/* Defaults to the label; give one when two rows share a label. */
			id?: string;
			label: string;
			icon?: ReactNode;
			/* Registry keys (lib/shortcuts.ts): "F2", "Shift+N". Drawn
			   right-aligned; binding them is the page's job. */
			shortcut?: string;
			onSelect?: () => void;
			to?: string;
			tone?: "destructive";
			disabled?: boolean;
	  }
	| { kind: "separator"; id?: string };

/* Menu glyphs take the outline weight, as every menu's do. */
export function MenuItems({ items }: { items: readonly MenuItem[] }) {
	return <IconWeightContext value="regular">{items.map(renderItem)}</IconWeightContext>;
}

function renderItem(item: MenuItem, index: number) {
	if (item.kind === "separator") {
		return <DropdownMenuSeparator key={item.id ?? `separator-${index}`} />;
	}
	const content = (
		<>
			{item.icon}
			<span className="min-w-0 flex-1 truncate">{item.label}</span>
			{item.shortcut ? (
				<ShortcutKeys {...shortcutKeycaps(item.shortcut)} size="sm" className="ml-auto pl-3" />
			) : null}
		</>
	);
	return (
		<DropdownMenuItem
			key={item.id ?? item.label}
			variant={item.tone === "destructive" ? "destructive" : "default"}
			disabled={item.disabled}
			onClick={item.onSelect}
			render={item.to ? <Link to={item.to} /> : undefined}
		>
			{content}
		</DropdownMenuItem>
	);
}
