import { observeElementReached } from "#/components/ui/observe-element-reached.ts";

/* Loads a list's next page when its end scrolls into view, in place of a
   "Load more" button. Render it last in the list, and only while more can
   load and nothing is loading: each time it mounts it asks once, then the
   loading state unmounts it. A short list that doesn't fill its container
   keeps the sentinel in view, so pages load until it fills or runs out. */
export function LoadMoreSentinel({ onReach }: { onReach: () => void }) {
	const watch = (node: HTMLDivElement | null) => (node ? observeElementReached(node, onReach) : undefined);
	return <div ref={watch} aria-hidden="true" className="h-px shrink-0" />;
}
