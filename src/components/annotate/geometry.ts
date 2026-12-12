import {
	type AnnotationPoint,
	type AnnotationShape,
	roundCoord,
	roundPoint,
	shapeBounds,
	strokePx,
} from "#shared/annotations.ts";

/* Pure maths for the drawing surface: where the picture sits in the player,
   Shift constraints, hit testing and moving shapes. The surface works in
   pixels of the picture (`width`×`height`) and stores shapes normalised. */

export type Rect = { x: number; y: number; width: number; height: number };
export type Px = readonly [number, number];

/** The picture's box inside a `boxWidth`×`boxHeight` element that shows a
 * `mediaWidth`×`mediaHeight` video with `object-fit: contain`: the frame
 * without its letterbox (bars above and below) or pillarbox (bars at the
 * sides). Unknown media dimensions fill the box. */
export function containRect(
	boxWidth: number,
	boxHeight: number,
	mediaWidth: number,
	mediaHeight: number,
): Rect {
	if (!(boxWidth > 0 && boxHeight > 0)) return { x: 0, y: 0, width: 0, height: 0 };
	if (!(mediaWidth > 0 && mediaHeight > 0)) return { x: 0, y: 0, width: boxWidth, height: boxHeight };
	const scale = Math.min(boxWidth / mediaWidth, boxHeight / mediaHeight);
	const width = mediaWidth * scale;
	const height = mediaHeight * scale;
	return { x: (boxWidth - width) / 2, y: (boxHeight - height) / 2, width, height };
}

/** Pixels on the picture to normalised, clamped and rounded coordinates. */
export function normalise([x, y]: Px, width: number, height: number): AnnotationPoint {
	return roundPoint([width > 0 ? x / width : 0, height > 0 ? y / height : 0]);
}

/** Shift on a line or arrow: the nearest multiple of 45°, keeping the length. */
export function constrainAngle(from: Px, to: Px): Px {
	const dx = to[0] - from[0];
	const dy = to[1] - from[1];
	const length = Math.hypot(dx, dy);
	if (length === 0) return to;
	const step = Math.PI / 4;
	const angle = Math.round(Math.atan2(dy, dx) / step) * step;
	return [from[0] + Math.cos(angle) * length, from[1] + Math.sin(angle) * length];
}

/** Shift on a box: a square (a circle for an ellipse) on screen, growing
 * toward the pointer from the anchor. */
export function constrainSquare(anchor: Px, to: Px): Px {
	const dx = to[0] - anchor[0];
	const dy = to[1] - anchor[1];
	const side = Math.max(Math.abs(dx), Math.abs(dy));
	return [anchor[0] + Math.sign(dx || 1) * side, anchor[1] + Math.sign(dy || 1) * side];
}

/** The pixel box between two corners, clamped to the picture. */
export function boxBetween(a: Px, b: Px, width: number, height: number) {
	const clampX = (value: number) => Math.min(width, Math.max(0, value));
	const clampY = (value: number) => Math.min(height, Math.max(0, value));
	const x1 = clampX(Math.min(a[0], b[0]));
	const y1 = clampY(Math.min(a[1], b[1]));
	const x2 = clampX(Math.max(a[0], b[0]));
	const y2 = clampY(Math.max(a[1], b[1]));
	return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

function distanceToSegment(p: Px, a: Px, b: Px) {
	const dx = b[0] - a[0];
	const dy = b[1] - a[1];
	const lengthSquared = dx * dx + dy * dy;
	const t =
		lengthSquared === 0
			? 0
			: Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lengthSquared));
	return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

/** The topmost shape under `point` (pixels), or -1. Strokes hit within
 * `tolerance` of their line; boxes, ellipses, highlights and text anywhere
 * inside their box. */
export function hitTest(
	shapes: readonly AnnotationShape[],
	point: Px,
	width: number,
	height: number,
	tolerance = 8,
): number {
	const toPx = ([x, y]: readonly [number, number]): Px => [x * width, y * height];
	for (let index = shapes.length - 1; index >= 0; index--) {
		const shape = shapes[index] as AnnotationShape;
		if (shape.type === "pen" || shape.type === "line" || shape.type === "arrow") {
			const reach = tolerance + strokePx(shape.width, width) / 2;
			const points = shape.type === "pen" ? shape.points.map(toPx) : [toPx(shape.from), toPx(shape.to)];
			if (
				points.length === 1 &&
				Math.hypot(point[0] - (points[0]?.[0] ?? 0), point[1] - (points[0]?.[1] ?? 0)) <= reach
			)
				return index;
			for (let segment = 1; segment < points.length; segment++) {
				if (distanceToSegment(point, points[segment - 1] as Px, points[segment] as Px) <= reach) return index;
			}
			continue;
		}
		const box = shapeBounds(shape, height > 0 ? width / height : 16 / 9);
		if (
			point[0] >= box.x * width - tolerance &&
			point[0] <= (box.x + box.w) * width + tolerance &&
			point[1] >= box.y * height - tolerance &&
			point[1] <= (box.y + box.h) * height + tolerance
		)
			return index;
	}
	return -1;
}

/** Moves a shape by (dx, dy), normalised, without letting any of it leave the picture. */
export function translateShape(
	shape: AnnotationShape,
	dx: number,
	dy: number,
	aspect = 16 / 9,
): AnnotationShape {
	const box = shapeBounds(shape, aspect);
	const moveX = Math.min(1 - (box.x + box.w), Math.max(-box.x, dx));
	const moveY = Math.min(1 - (box.y + box.h), Math.max(-box.y, dy));
	const move = ([x, y]: readonly [number, number]) => roundPoint([x + moveX, y + moveY]);
	switch (shape.type) {
		case "pen":
			return { ...shape, points: shape.points.map(move) };
		case "line":
		case "arrow":
			return { ...shape, from: move(shape.from), to: move(shape.to) };
		case "rect":
		case "ellipse":
		case "highlight":
			return { ...shape, x: roundCoord(shape.x + moveX), y: roundCoord(shape.y + moveY) };
		case "text":
			return { ...shape, at: move(shape.at) };
	}
}
