// Adapted from pingdotgg/lawn (MIT)
//
// Multi-select for the items of a MediaGrid or MediaTable: a check or
// ⌘-click toggles, ⇧-click (or ⇧ with an arrow key) extends from the last
// one toggled, and the selection resets when `scope` changes (another
// folder or tab). Esc is the FloatingActionBar's: it clears while it shows.
import { useCallback, useMemo, useState } from "react";

const EMPTY_SELECTION: ReadonlySet<never> = new Set();

export function toggleSelection<T>(selected: ReadonlySet<T>, id: T) {
	const next = new Set(selected);
	if (!next.delete(id)) next.add(id);
	return next;
}

/** Adds every id between the anchor and the target (inclusive) to the selection. */
export function selectRange<T>(
	orderedIds: readonly T[],
	anchorId: T | null,
	targetId: T,
	selected: ReadonlySet<T>,
) {
	const targetIndex = orderedIds.indexOf(targetId);
	const anchorIndex = anchorId === null ? -1 : orderedIds.indexOf(anchorId);
	if (targetIndex === -1) return new Set(selected);
	if (anchorIndex === -1) return new Set(selected).add(targetId);
	const start = Math.min(anchorIndex, targetIndex);
	const end = Math.max(anchorIndex, targetIndex);
	return new Set([...selected, ...orderedIds.slice(start, end + 1)]);
}

/** Shift extends from the anchor when there is one; otherwise toggles. The clicked id becomes the anchor. */
export function clickSelection<T>(
	orderedIds: readonly T[],
	current: { selected: ReadonlySet<T>; anchor: T | null },
	id: T,
	extendRange: boolean,
) {
	const shouldExtend =
		extendRange && current.anchor !== null && current.anchor !== id && orderedIds.includes(current.anchor);
	return {
		selected: shouldExtend
			? selectRange(orderedIds, current.anchor, id, current.selected)
			: toggleSelection(current.selected, id),
		anchor: id,
	};
}

/** Drops ids that are gone, returning the same set when nothing changed. */
export function pruneSelection<T>(selected: ReadonlySet<T>, existingIds: ReadonlySet<T>) {
	for (const id of selected) {
		if (!existingIds.has(id)) return new Set([...selected].filter((item) => existingIds.has(item)));
	}
	return selected;
}

export function useMediaSelection<T>(orderedIds: readonly T[], scope: unknown) {
	const [state, setState] = useState<{ scope: unknown; selected: ReadonlySet<T>; anchor: T | null }>({
		scope,
		selected: EMPTY_SELECTION,
		anchor: null,
	});

	if (state.scope !== scope) {
		setState({ scope, selected: EMPTY_SELECTION, anchor: null });
	}

	const existingIds = useMemo(() => new Set(orderedIds), [orderedIds]);
	const selectedIds = useMemo(
		() => (state.scope === scope ? pruneSelection(state.selected, existingIds) : EMPTY_SELECTION),
		[existingIds, scope, state.scope, state.selected],
	);
	const anchor =
		state.scope === scope && state.anchor !== null && existingIds.has(state.anchor) ? state.anchor : null;

	const toggle = (id: T, extendRange: boolean) => {
		setState({ scope, ...clickSelection(orderedIds, { selected: selectedIds, anchor }, id, extendRange) });
	};

	const selectAll = () => {
		setState({ scope, selected: new Set(orderedIds), anchor: null });
	};

	const clear = useCallback(() => {
		setState((current) => ({ ...current, selected: EMPTY_SELECTION, anchor: null }));
	}, []);

	/* ⇧+arrow: add everything from the anchor (or `start`) to `id`, keeping
	   the anchor. */
	const extendTo = (id: T, start?: T) => {
		const from = anchor ?? start ?? id;
		setState({ scope, selected: selectRange(orderedIds, from, id, selectedIds), anchor: from });
	};

	return { selectedIds, toggle, extendTo, selectAll, clear };
}
