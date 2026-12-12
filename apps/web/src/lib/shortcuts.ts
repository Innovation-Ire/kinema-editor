import { useEffect, useId, useRef, useSyncExternalStore } from "react";

/* The keymap: every keyboard shortcut in the app is registered here, so
   one listener dispatches them and the shortcut sheet (`?`) lists exactly
   what the open page supports (docs/design/principles.md, principle 10).

   A page registers its shortcuts with `useShortcuts` while it is mounted;
   the shell registers the global ones. A shortcut with `run` is bound by
   the registry's listener. One without `run` is listed only, for keys a
   component still handles itself (the player's own listener).

   Keys are written as combos: "Mod+K" (⌘ on a Mac, Ctrl elsewhere),
   "Shift+N", "Alt+ArrowUp", "?", "F2", "[". A space makes a sequence:
   "G H" is G, then H within a second. `keys` may list alternatives.

   Single keys never fire while typing in a field, or inside a menu or a
   dialog; `inFields` lets a modifier chord (⌘K) fire anywhere.

   Priority is by scope, not by mount order: a "page" registration (the
   default) always wins a key it shares with a "shell" one (the shell's
   global keys), whichever registered first. Effects run children first,
   so on a full page load the page registers before the shell; order alone
   would hand the key to the shell. Within a scope the later registration
   wins (a drawing surface opened on the video page takes V from it). */

export type ShortcutGroup = "Global" | "Navigation" | "Lists" | "Player" | "Comments" | "Drawing" | "Page";

/* The sheet lists groups in this order. */
export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
	"Global",
	"Navigation",
	"Page",
	"Lists",
	"Player",
	"Comments",
	"Drawing",
];

export type Shortcut = {
	/* Unique within the app, e.g. "folder.upload". */
	id: string;
	/* Sentence case, the action: "Upload", "Go to home". */
	label: string;
	keys: string | readonly string[];
	group: ShortcutGroup;
	run?: (event: KeyboardEvent) => void;
	/* Fire while a text field, menu or dialog has focus (modifier chords). */
	inFields?: boolean;
	/* False keeps it registered but neither listed nor bound. */
	enabled?: boolean;
};

/* "shell": the app frame's global keys. "page": everything a page or its parts register. */
export type ShortcutScope = "shell" | "page";

const SCOPE_RANK: Record<ShortcutScope, number> = { shell: 0, page: 1 };

type Registration = { scope: ShortcutScope; order: number; shortcuts: readonly Shortcut[] };

const registrations = new Map<string, Registration>();
const listeners = new Set<() => void>();
let snapshot: readonly Shortcut[] = [];
let nextOrder = 0;

function publish() {
	snapshot = [...registrations.values()]
		.sort((a, b) => SCOPE_RANK[a.scope] - SCOPE_RANK[b.scope] || a.order - b.order)
		.flatMap((registration) => registration.shortcuts)
		.filter((shortcut) => shortcut.enabled !== false);
	for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

const getSnapshot = () => snapshot;

/* Every enabled shortcut, the shell's first, then the page's in registration order. */
export function useShortcutList(): readonly Shortcut[] {
	return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/* Registers `shortcuts` while the calling component is mounted. Handlers
   are read at key time, so inline functions don't re-register; the list
   re-registers when an id, label, key or enabled flag changes. Only the
   shell passes `scope: "shell"`. */
export function useShortcuts(
	shortcuts: readonly Shortcut[],
	{ scope = "page" }: { scope?: ShortcutScope } = {},
) {
	const id = useId();
	const latest = useRef(shortcuts);
	latest.current = shortcuts;
	const signature = shortcuts
		.map((shortcut) =>
			[shortcut.id, shortcut.label, String(shortcut.keys), shortcut.group, shortcut.enabled !== false].join(
				"\u0000",
			),
		)
		.join("\n");

	// biome-ignore lint/correctness/useExhaustiveDependencies: the signature stands for the list; handlers are read through the ref
	useEffect(() => {
		const bound = latest.current.map((shortcut) => ({
			...shortcut,
			run: shortcut.run
				? (event: KeyboardEvent) => latest.current.find((entry) => entry.id === shortcut.id)?.run?.(event)
				: undefined,
		}));
		const existing = registrations.get(id);
		registrations.set(id, { scope, order: existing?.order ?? nextOrder++, shortcuts: bound });
		ensureListener();
		publish();
		return () => {
			registrations.delete(id);
			publish();
		};
	}, [id, signature, scope]);
}

/* ---- Display ---------------------------------------------------------- */

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

const KEY_GLYPHS: Record<string, string> = {
	Mod: isMac ? "⌘" : "Ctrl",
	Shift: "⇧",
	Alt: isMac ? "⌥" : "Alt",
	ArrowUp: "↑",
	ArrowDown: "↓",
	ArrowLeft: "←",
	ArrowRight: "→",
	Enter: "↵",
	Escape: "Esc",
	Backspace: "⌫",
	Space: "Space",
};

const glyph = (part: string) => KEY_GLYPHS[part] ?? (part.length === 1 ? part.toUpperCase() : part);

/* The first alternative as keycaps: a chord's keys ("⌘", "K"), or a
   sequence's steps ("G", "H"). Feed it to ui/kbd's ShortcutKeys. */
export function shortcutKeycaps(keys: Shortcut["keys"]): { keys?: string[]; sequence?: string[] } {
	const first = typeof keys === "string" ? keys : (keys[0] ?? "");
	const steps = first.split(" ");
	if (steps.length > 1) return { sequence: steps.map((step) => step.split("+").map(glyph).join("")) };
	return { keys: first.split("+").map(glyph) };
}

/* One line for a tooltip's keycap (KeyTooltip `shortcut`): "⌘K", "⇧N",
   "G H". */
export function formatShortcut(keys: Shortcut["keys"]): string {
	const { keys: chord, sequence } = shortcutKeycaps(keys);
	return sequence ? sequence.join(" ") : (chord ?? []).join(isMac ? "" : "+");
}

/* ---- Matching --------------------------------------------------------- */

type Combo = { key: string; mod: boolean; shift: boolean; alt: boolean };

function parseCombo(text: string): Combo {
	const parts = text.split("+");
	const key = parts.pop() ?? "";
	return {
		key: key === "Space" ? " " : key.length === 1 ? key.toLowerCase() : key,
		mod: parts.includes("Mod"),
		shift: parts.includes("Shift"),
		alt: parts.includes("Alt"),
	};
}

function matches(combo: Combo, event: KeyboardEvent) {
	const mod = isMac ? event.metaKey : event.ctrlKey;
	const otherMod = isMac ? event.ctrlKey : event.metaKey;
	if (combo.mod !== mod || otherMod || combo.alt !== event.altKey) return false;
	const letter = /^[a-z]$/.test(combo.key);
	/* A punctuation key ("?", "[") already says whether Shift was down. */
	if ((letter || combo.key.length > 1) && combo.shift !== event.shiftKey) return false;
	const pressed = event.key.length === 1 ? event.key.toLowerCase() : event.key;
	if (pressed === combo.key) return true;
	/* Alt and some layouts change event.key; the physical key still counts. */
	return letter && event.code === `Key${combo.key.toUpperCase()}`;
}

const FIELD = "input, textarea, select, [contenteditable=''], [contenteditable='true']";
const LAYER = "[role='menu'], [role='listbox'], [role='dialog'], [role='alertdialog']";

/* The first step of a sequence ("G" of "G H"), waiting for its second. */
let pending: { combo: string; at: number } | null = null;
const SEQUENCE_MS = 1000;
let listening = false;

function ensureListener() {
	if (listening || typeof window === "undefined") return;
	listening = true;
	window.addEventListener("keydown", onKeyDown);
}

function onKeyDown(event: KeyboardEvent) {
	if (event.defaultPrevented || event.isComposing) return;
	const origin = event.composedPath()[0];
	const element = origin instanceof Element ? origin : null;
	const guarded = element?.closest(FIELD) != null || element?.closest(LAYER) != null;
	const waiting = pending && event.timeStamp - pending.at < SEQUENCE_MS ? pending.combo : null;
	pending = null;

	/* A sequence's second step beats a single key (G then L goes to
	   selects even where L alone seeks); then highest priority first: the
	   page's bindings, latest first, then the shell's. */
	for (const sequence of waiting ? [true, false] : [false]) {
		for (let index = snapshot.length - 1; index >= 0; index -= 1) {
			const shortcut = snapshot[index];
			if (!shortcut?.run || (guarded && !shortcut.inFields)) continue;
			const alternatives = typeof shortcut.keys === "string" ? [shortcut.keys] : shortcut.keys;
			for (const keys of alternatives) {
				const steps = keys.split(" ");
				if (steps.length > 1 !== sequence || (sequence && steps[0] !== waiting)) continue;
				if (!matches(parseCombo(steps.at(-1) ?? ""), event)) continue;
				event.preventDefault();
				shortcut.run(event);
				return;
			}
		}
	}

	/* Not a shortcut on its own: maybe the first step of a sequence. */
	if (guarded) return;
	for (const shortcut of snapshot) {
		const alternatives = typeof shortcut.keys === "string" ? [shortcut.keys] : shortcut.keys;
		for (const keys of alternatives) {
			const steps = keys.split(" ");
			const first = steps[0];
			if (steps.length > 1 && first && matches(parseCombo(first), event)) {
				pending = { combo: first, at: event.timeStamp };
				return;
			}
		}
	}
}
