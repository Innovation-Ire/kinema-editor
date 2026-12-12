import { type RefObject, useLayoutEffect, useState } from "react";
import { containRect, type Rect } from "./geometry.ts";

/* Where the picture sits inside `container`: the media element's box
   (relative to the container) narrowed to its `object-fit: contain`
   content, the frame without letterbox or pillarbox bars. Kept current
   through resizes, full screen and new metadata. `remeasureKey` re-runs
   the measurement when the media element is replaced. */

type MediaLike = HTMLElement & { videoWidth?: number; videoHeight?: number };

const EMPTY: Rect = { x: 0, y: 0, width: 0, height: 0 };

const sameRect = (a: Rect, b: Rect) =>
	Math.abs(a.x - b.x) < 0.5 &&
	Math.abs(a.y - b.y) < 0.5 &&
	Math.abs(a.width - b.width) < 0.5 &&
	Math.abs(a.height - b.height) < 0.5;

export function usePictureRect(
	containerRef: RefObject<HTMLElement | null>,
	mediaRef: RefObject<MediaLike | null>,
	{ fallbackAspect, remeasureKey }: { fallbackAspect: number; remeasureKey?: unknown },
): Rect {
	const [rect, setRect] = useState<Rect>(EMPTY);

	useLayoutEffect(() => {
		// The key is only a trigger: a new media element needs new listeners.
		void remeasureKey;
		const container = containerRef.current;
		const media = mediaRef.current;
		if (!container || !media) return;
		const measure = () => {
			const outer = container.getBoundingClientRect();
			const box = media.getBoundingClientRect();
			const mediaWidth = media.videoWidth || fallbackAspect;
			const mediaHeight = media.videoHeight || 1;
			const inner = containRect(box.width, box.height, mediaWidth, mediaHeight);
			const next = {
				x: box.left - outer.left + inner.x,
				y: box.top - outer.top + inner.y,
				width: inner.width,
				height: inner.height,
			};
			setRect((current) => (sameRect(current, next) ? current : next));
		};
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(container);
		observer.observe(media);
		const events = ["loadedmetadata", "resize", "durationchange"];
		for (const name of events) media.addEventListener(name, measure);
		document.addEventListener("fullscreenchange", measure);
		return () => {
			observer.disconnect();
			for (const name of events) media.removeEventListener(name, measure);
			document.removeEventListener("fullscreenchange", measure);
		};
	}, [containerRef, mediaRef, fallbackAspect, remeasureKey]);

	return rect;
}
