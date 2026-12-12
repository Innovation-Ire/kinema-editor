import type { ReactNode } from "react";
import { useEffect, useId, useRef, useSyncExternalStore } from "react";

/* The ⌘K command registry. Pages
   contribute their contextual group ("On this video", "In this folder")
   with `useRegisterCommands` while they are mounted; the shell contributes
   the global ones ("Go to"). The palette reads `useCommandGroups` and shows
   page groups first, then the shell's.

   A command's `run` is read when it's chosen, so inline handlers don't
   re-register; the group re-registers when an id, label, hint or disabled
   flag changes. */

export type Command = {
	/* Unique within its group, e.g. "folder.upload". */
	id: string;
	/* Sentence case: "Upload", "Go to settings". */
	label: string;
	icon?: ReactNode;
	/* The registry's keys ("Shift+N", "G H"), drawn right-aligned. */
	shortcut?: string;
	/* Extra words the palette's filter matches ("theme", "dark"). */
	keywords?: readonly string[];
	/* A muted second label (a path, the current value). */
	hint?: string;
	disabled?: boolean;
	run: () => void;
};

export type CommandGroup = {
	/* The group's key and heading: "On this video", "Go to". */
	heading: string;
	commands: readonly Command[];
	/* "page" groups list before "global" ones. */
	scope: "page" | "global";
};

type Registration = { order: number; group: CommandGroup };

const registrations = new Map<string, Registration>();
const listeners = new Set<() => void>();
let snapshot: readonly CommandGroup[] = [];
let nextOrder = 0;

function publish() {
	const ordered = [...registrations.values()].sort((a, b) => {
		if (a.group.scope !== b.group.scope) return a.group.scope === "page" ? -1 : 1;
		/* The newest page group (the page on screen) first; globals in order. */
		return a.group.scope === "page" ? b.order - a.order : a.order - b.order;
	});
	/* Groups that share a heading and scope (the sidebar's Inbox row and the
	   shell both add to "Go to") list as one, where the first one sits. */
	const merged = new Map<string, CommandGroup>();
	for (const { group } of ordered) {
		const key = `${group.scope}\u0000${group.heading}`;
		const commands = group.commands.filter((command) => !command.disabled);
		const existing = merged.get(key);
		merged.set(
			key,
			existing ? { ...existing, commands: [...existing.commands, ...commands] } : { ...group, commands },
		);
	}
	snapshot = [...merged.values()].filter((group) => group.commands.length > 0);
	for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

const getSnapshot = () => snapshot;

export function useCommandGroups(): readonly CommandGroup[] {
	return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useRegisterCommands(
	heading: string,
	commands: readonly Command[],
	{ scope = "page" }: { scope?: CommandGroup["scope"] } = {},
) {
	const id = useId();
	const latest = useRef(commands);
	latest.current = commands;
	const signature = commands
		.map((command) =>
			[command.id, command.label, command.shortcut ?? "", command.hint ?? "", command.disabled === true].join(
				"\u0000",
			),
		)
		.join("\n");

	// biome-ignore lint/correctness/useExhaustiveDependencies: the signature stands for the list; handlers and icons are read through the ref
	useEffect(() => {
		const bound = latest.current.map((command) => ({
			...command,
			run: () => latest.current.find((entry) => entry.id === command.id)?.run(),
		}));
		const existing = registrations.get(id);
		registrations.set(id, {
			order: existing?.order ?? nextOrder++,
			group: { heading, scope, commands: bound },
		});
		publish();
		return () => {
			registrations.delete(id);
			publish();
		};
	}, [id, heading, scope, signature]);
}

/* Whether a command matches the palette's query: every word of the query
   starts a word of its label, hint or keywords. */
export function commandMatches(command: Command, query: string) {
	const words = query.toLowerCase().split(/\s+/).filter(Boolean);
	if (words.length === 0) return true;
	const haystack = [command.label, command.hint ?? "", ...(command.keywords ?? [])]
		.join(" ")
		.toLowerCase()
		.split(/[\s/·,.-]+/);
	return words.every((word) => haystack.some((part) => part.startsWith(word)));
}
