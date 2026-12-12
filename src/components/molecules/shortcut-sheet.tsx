import { Dialog, DialogContent, DialogHeader, DialogTitle } from "#/components/ui/dialog.tsx";
import { ShortcutKeys } from "#/components/ui/kbd.tsx";
import { SHORTCUT_GROUPS, type Shortcut, shortcutKeycaps, useShortcutList } from "#/lib/shortcuts.ts";

/* Every shortcut the open page supports, read from the keymap
   (lib/shortcuts.ts): the shell's global ones plus whatever the page has
   registered. `?` opens it anywhere (the shell binds that). A 520px dialog
   of groups; rows are 32px, the label in small text, the keys right. A
   shortcut with more than one binding shows each. */
export function ShortcutSheet({
	open,
	onOpenChange,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const shortcuts = useShortcutList();
	const groups = SHORTCUT_GROUPS.map((group) => ({
		group,
		rows: dedupe(shortcuts.filter((shortcut) => shortcut.group === group)),
	})).filter((entry) => entry.rows.length > 0);
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="gap-6 sm:max-w-[520px]">
				<DialogHeader>
					<DialogTitle>Keyboard shortcuts</DialogTitle>
				</DialogHeader>
				<div className="-mx-1 flex flex-col gap-6">
					{groups.map(({ group, rows }) => (
						<section key={group} aria-labelledby={`shortcuts-${group}`} className="flex flex-col">
							<h3 id={`shortcuts-${group}`} className="px-1 pb-1 text-mini font-medium text-muted-foreground">
								{group}
							</h3>
							<ul className="flex flex-col">
								{rows.map((shortcut) => (
									<li key={shortcut.id} className="flex h-8 items-center gap-3 px-1">
										<span className="min-w-0 flex-1 truncate text-small text-foreground">
											{shortcut.label}
										</span>
										<span className="flex shrink-0 items-center gap-2">
											{alternatives(shortcut).map((keys, index) => (
												<span key={keys} className="flex items-center gap-2">
													{index > 0 ? <span className="text-mini text-muted-foreground">or</span> : null}
													<ShortcutKeys {...shortcutKeycaps(keys)} size="sm" />
												</span>
											))}
										</span>
									</li>
								))}
							</ul>
						</section>
					))}
				</div>
			</DialogContent>
		</Dialog>
	);
}

const alternatives = (shortcut: Shortcut) =>
	typeof shortcut.keys === "string" ? [shortcut.keys] : [...shortcut.keys];

/* Two registrations of the same action (two lists on one page) list once. */
function dedupe(rows: readonly Shortcut[]) {
	const seen = new Set<string>();
	return rows.filter((row) => {
		const key = `${row.label}\u0000${String(row.keys)}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}
