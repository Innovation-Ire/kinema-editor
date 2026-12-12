import { useSyncExternalStore } from "react";

/* Two pieces of sidebar state that outlive a reload: whether the desktop
   sidebar is collapsed to its rail, and which folders are open in the
   tree. Both live in localStorage and every subscriber sees a change. */

const COLLAPSED_KEY = "kinema.sidebar.collapsed";
const EXPANDED_KEY = "kinema.sidebar.expanded";

function read<T>(key: string, fallback: T, parse: (raw: string) => T): T {
	try {
		const raw = localStorage.getItem(key);
		return raw === null ? fallback : parse(raw);
	} catch {
		return fallback;
	}
}

function write(key: string, value: string) {
	try {
		localStorage.setItem(key, value);
	} catch {}
}

function createStore<T>(initial: T) {
	let value = initial;
	const listeners = new Set<() => void>();
	return {
		get: () => value,
		set(next: T) {
			value = next;
			for (const listener of listeners) listener();
		},
		subscribe(listener: () => void) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
}

const collapsed = createStore(read(COLLAPSED_KEY, false, (raw) => raw === "true"));

export function useSidebarCollapsed() {
	return useSyncExternalStore(collapsed.subscribe, collapsed.get, collapsed.get);
}

export function setSidebarCollapsed(next: boolean) {
	write(COLLAPSED_KEY, String(next));
	collapsed.set(next);
}

/* Pages that want the room (video, compare: staticData.sidebar "rail")
   collapse the sidebar to its rail on entry and leave the remembered state
   alone, so leaving restores it. Expanding it on such a page is
   remembered for that kind of page (its route id) instead. */
const RAIL_EXPANDED_KEY = "kinema.sidebar.expandedOn";
const railExpanded = createStore<ReadonlySet<string>>(
	read(RAIL_EXPANDED_KEY, new Set<string>(), (raw) => {
		const parsed: unknown = JSON.parse(raw);
		return new Set(Array.isArray(parsed) ? parsed.filter((id) => typeof id === "string") : []);
	}),
);

export function useRailPageExpanded(pageKind: string | undefined) {
	return useSyncExternalStore(
		railExpanded.subscribe,
		() => (pageKind ? railExpanded.get().has(pageKind) : false),
		() => false,
	);
}

export function setRailPageExpanded(pageKind: string, open: boolean) {
	const next = new Set(railExpanded.get());
	if (open) next.add(pageKind);
	else next.delete(pageKind);
	write(RAIL_EXPANDED_KEY, JSON.stringify([...next]));
	railExpanded.set(next);
}

const expanded = createStore<ReadonlySet<string>>(
	read(EXPANDED_KEY, new Set<string>(), (raw) => {
		const parsed: unknown = JSON.parse(raw);
		return new Set(Array.isArray(parsed) ? parsed.filter((id) => typeof id === "string") : []);
	}),
);

export function useFolderExpanded(projectId: string) {
	return useSyncExternalStore(
		expanded.subscribe,
		() => expanded.get().has(projectId),
		() => false,
	);
}

export function setFolderExpanded(projectIds: readonly string[], open: boolean) {
	const current = expanded.get();
	if (projectIds.every((id) => current.has(id) === open)) return;
	const next = new Set(current);
	for (const id of projectIds) {
		if (open) next.add(id);
		else next.delete(id);
	}
	write(EXPANDED_KEY, JSON.stringify([...next]));
	expanded.set(next);
}
