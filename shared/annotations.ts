// Frame annotations: drawings on a video frame, attached to a comment.
//
// One compact, versioned vector format shared by the browser, the Worker,
// the CLI, Kinema Desktop and AI agents, so any of them can read, write,
// validate and render a drawing without a browser:
//
//   { "v": 1, "shapes": [...], "range"?: { "start": 12.5, "end": 14 } }
//
// Coordinates are normalised to the video's displayed picture: 0..1 across
// the frame itself, excluding any letterboxing, with [0, 0] the top-left
// corner. A drawing therefore lands on the same pixels at any player size,
// aspect ratio or full screen. Lengths (stroke widths, text size) are
// fractions of the frame's width. Without `range` the drawing belongs to the
// comment's own frame (its timestampSeconds); with one it shows from `start`
// to `end` seconds.
//
// `toSvg` renders the same elements the web overlay draws (both go through
// `shapeElements`), so a server or agent can produce an SVG (or rasterise it
// to a PNG) that matches what reviewers saw.

import { z } from "zod";
import { lazySchema } from "./lazy.ts";

// ---------------------------------------------------------------------------
// Palette

export const ANNOTATION_COLORS = ["red", "yellow", "green", "blue", "white", "accent"] as const;
export type AnnotationColor = (typeof ANNOTATION_COLORS)[number];

/** The ink for each colour. Drawings sit on video, not on an app surface, so
 * they keep one theme-independent value, picked from the design system's hue
 * ladders where one fits (red hue-red-66, green hue-green-79, blue
 * hue-blue-70, white key-white, accent the brand red); yellow has no ladder
 * and is the L88 yellow. */
export const ANNOTATION_COLOR_HEX: Record<AnnotationColor, string> = {
	red: "#f4514f",
	yellow: "#fbd530",
	green: "#70d66e",
	blue: "#6e9bff",
	white: "#f2f2f0",
	accent: "#ff3616",
};

export const ANNOTATION_COLOR_LABEL: Record<AnnotationColor, string> = {
	red: "Red",
	yellow: "Yellow",
	green: "Green",
	blue: "Blue",
	white: "White",
	accent: "Accent",
};

// ---------------------------------------------------------------------------
// Limits and defaults

export const ANNOTATION_VERSION = 1;
export const MAX_SHAPES = 200;
export const MAX_PEN_POINTS = 2_000;
/** The whole annotation, serialised as JSON (UTF-8 bytes). */
export const MAX_ANNOTATION_BYTES = 64 * 1024;
export const MAX_TEXT_LENGTH = 500;
export const MAX_LABEL_LENGTH = 200;

/** Default stroke width: 0.4% of the frame's width (about 8px on 1080p). */
export const DEFAULT_STROKE_WIDTH = 0.004;
/** Default text size: 3% of the frame's width (about 58px on 1080p). */
export const DEFAULT_TEXT_SIZE = 0.03;
/** How opaque a highlight's fill is. */
export const HIGHLIGHT_OPACITY = 0.3;
/** Coordinates are stored to 4 decimals: under half a pixel on a 4K frame. */
export const COORD_PRECISION = 4;

// ---------------------------------------------------------------------------
// Schema

const coord = lazySchema(() => z.number().min(0).max(1));
const point = lazySchema(() => z.tuple([coord, coord]));
const color = lazySchema(() => z.enum(ANNOTATION_COLORS));
const label = lazySchema(() => z.string().trim().min(1).max(MAX_LABEL_LENGTH).optional());
const strokeWidth = lazySchema(() => z.number().positive().max(0.05));
const extent = lazySchema(() => z.number().min(0).max(1));
/* A box may end a hair past the edge from rounding. */
const EDGE_SLACK = 1e-3;

const penShape = lazySchema(() =>
	z.object({
		type: z.literal("pen"),
		color,
		width: strokeWidth,
		/** A freehand stroke through these points, drawn smoothed. */
		points: z.array(point).min(1).max(MAX_PEN_POINTS),
		label,
	}),
);

const segmentFields = { color, width: strokeWidth, from: point, to: point, label };
const lineShape = lazySchema(() => z.object({ type: z.literal("line"), ...segmentFields }));
/** A line with a head at `to`. */
const arrowShape = lazySchema(() => z.object({ type: z.literal("arrow"), ...segmentFields }));

const boxFields = { x: coord, y: coord, w: extent, h: extent };
const rectShape = lazySchema(() =>
	z.object({ type: z.literal("rect"), color, width: strokeWidth, ...boxFields, label }),
);
/** The ellipse inscribed in the box. */
const ellipseShape = lazySchema(() =>
	z.object({ type: z.literal("ellipse"), color, width: strokeWidth, ...boxFields, label }),
);
/** A translucent filled box. */
const highlightShape = lazySchema(() =>
	z.object({ type: z.literal("highlight"), color, ...boxFields, label }),
);

const textShape = lazySchema(() =>
	z.object({
		type: z.literal("text"),
		color,
		/** The top-left corner of the first line. */
		at: point,
		text: z.string().trim().min(1).max(MAX_TEXT_LENGTH),
		/** Font size as a fraction of the frame's width. */
		size: z.number().min(0.005).max(0.2),
		label,
	}),
);

const boxFits = (shape: { x: number; y: number; w: number; h: number }) =>
	shape.x + shape.w <= 1 + EDGE_SLACK && shape.y + shape.h <= 1 + EDGE_SLACK;

export const shapeSchema = lazySchema(() =>
	z
		.discriminatedUnion("type", [
			penShape,
			lineShape,
			arrowShape,
			rectShape,
			ellipseShape,
			highlightShape,
			textShape,
		])
		.refine((shape) => !("w" in shape) || boxFits(shape), { message: "The box runs off the frame." }),
);

export const annotationRangeSchema = lazySchema(() =>
	z
		.object({ start: z.number().min(0), end: z.number().min(0) })
		.refine((range) => range.end >= range.start, { message: "The range ends before it starts." }),
);

export const annotationSchema = lazySchema(() =>
	z
		.object({
			v: z.literal(ANNOTATION_VERSION),
			shapes: z.array(shapeSchema).min(1).max(MAX_SHAPES),
			range: annotationRangeSchema.optional(),
		})
		.superRefine((annotation, context) => {
			const bytes = annotationBytes(annotation);
			if (bytes > MAX_ANNOTATION_BYTES) {
				context.addIssue({
					code: "custom",
					message: `The annotation is ${bytes} bytes; the limit is ${MAX_ANNOTATION_BYTES}.`,
				});
			}
		}),
);

export type AnnotationPoint = [number, number];
export type AnnotationShape = z.infer<typeof shapeSchema>;
export type AnnotationShapeType = AnnotationShape["type"];
export type Annotation = z.infer<typeof annotationSchema>;
export type AnnotationRange = z.infer<typeof annotationRangeSchema>;

export const SHAPE_TYPES = [
	"pen",
	"arrow",
	"line",
	"rect",
	"ellipse",
	"text",
	"highlight",
] as const satisfies readonly AnnotationShapeType[];

export function annotationBytes(annotation: unknown) {
	return new TextEncoder().encode(JSON.stringify(annotation)).byteLength;
}

/** A valid annotation, or null. */
export function parseAnnotation(value: unknown): Annotation | null {
	const result = annotationSchema.safeParse(value);
	return result.success ? result.data : null;
}

const readCache = new WeakMap<object, Annotation | null>();

/** The valid annotation on anything that carries one (a comment), or null.
 * Cached per object, so rendering a list re-validates nothing. */
export function readAnnotation(carrier: object): Annotation | null {
	if (readCache.has(carrier)) return readCache.get(carrier) ?? null;
	const value = (carrier as { annotation?: unknown }).annotation;
	const annotation = value == null ? null : parseAnnotation(value);
	readCache.set(carrier, annotation);
	return annotation;
}

/** Whether the annotation shows at `seconds`: within its range, or near its
 * comment's frame (from half a frame before to `holdSeconds` after, so it
 * stays up long enough to see while playing or scrubbing). */
export function annotationVisibleAt(
	annotation: Annotation,
	commentSeconds: number,
	seconds: number,
	{ frameSeconds = 1 / 24, holdSeconds = 0.5 }: { frameSeconds?: number; holdSeconds?: number } = {},
) {
	if (annotation.range) return seconds >= annotation.range.start && seconds <= annotation.range.end;
	return (
		seconds >= commentSeconds - frameSeconds / 2 &&
		seconds <= commentSeconds + Math.max(holdSeconds, frameSeconds)
	);
}

// ---------------------------------------------------------------------------
// Numbers and paths

export function roundCoord(value: number) {
	const factor = 10 ** COORD_PRECISION;
	return Math.round(Math.min(1, Math.max(0, value)) * factor) / factor;
}

export function roundPoint([x, y]: readonly [number, number]): AnnotationPoint {
	return [roundCoord(x), roundCoord(y)];
}

function distanceToSegment(
	[px, py]: readonly [number, number],
	[ax, ay]: readonly [number, number],
	[bx, by]: readonly [number, number],
) {
	const dx = bx - ax;
	const dy = by - ay;
	const lengthSquared = dx * dx + dy * dy;
	if (lengthSquared === 0) return Math.hypot(px - ax, py - ay);
	const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lengthSquared));
	return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/** Ramer–Douglas–Peucker: the fewest points that stay within `tolerance` of
 * the path. Iterative, so a long stroke can't overflow the stack. Keeps the
 * first and last points; returns a copy. */
export function simplifyPath<P extends readonly [number, number]>(
	points: readonly P[],
	tolerance: number,
): P[] {
	if (points.length <= 2) return [...points];
	const keep = new Uint8Array(points.length);
	keep[0] = 1;
	keep[points.length - 1] = 1;
	const stack: [number, number][] = [[0, points.length - 1]];
	while (stack.length > 0) {
		const [first, last] = stack.pop() as [number, number];
		let farthest = -1;
		let farthestDistance = tolerance;
		const a = points[first] as P;
		const b = points[last] as P;
		for (let index = first + 1; index < last; index++) {
			const distance = distanceToSegment(points[index] as P, a, b);
			if (distance > farthestDistance) {
				farthest = index;
				farthestDistance = distance;
			}
		}
		if (farthest !== -1) {
			keep[farthest] = 1;
			stack.push([first, farthest], [farthest, last]);
		}
	}
	return points.filter((_, index) => keep[index] === 1);
}

/** Simplifies until the path fits `maxPoints`, doubling the tolerance as needed. */
export function simplifyPathToFit<P extends readonly [number, number]>(
	points: readonly P[],
	tolerance: number,
	maxPoints = MAX_PEN_POINTS,
): P[] {
	let simplified = simplifyPath(points, tolerance);
	let current = tolerance > 0 ? tolerance : 1e-4;
	while (simplified.length > maxPoints) {
		current *= 2;
		simplified = simplifyPath(points, current);
	}
	return simplified;
}

// ---------------------------------------------------------------------------
// Geometry, shared by the web overlay and toSvg

const round2 = (value: number) => Math.round(value * 100) / 100;

/** A pen path through the points in pixels, smoothed with quadratic curves
 * through the midpoints. One point draws a dot (a zero-length round cap). */
export function penPathData(points: readonly (readonly [number, number])[], width: number, height: number) {
	const pixels = points.map(([x, y]) => [round2(x * width), round2(y * height)] as const);
	const [first, ...rest] = pixels;
	if (!first) return "";
	if (rest.length === 0) return `M${first[0]} ${first[1]}L${first[0]} ${first[1]}`;
	if (rest.length === 1) return `M${first[0]} ${first[1]}L${rest[0]?.[0]} ${rest[0]?.[1]}`;
	let d = `M${first[0]} ${first[1]}`;
	for (let index = 1; index < pixels.length - 1; index++) {
		const [cx, cy] = pixels[index] as readonly [number, number];
		const [nx, ny] = pixels[index + 1] as readonly [number, number];
		d += `Q${cx} ${cy} ${round2((cx + nx) / 2)} ${round2((cy + ny) / 2)}`;
	}
	const last = pixels.at(-1) as readonly [number, number];
	return `${d}L${last[0]} ${last[1]}`;
}

/** An arrow's shaft end and head triangle, in pixels. The head scales with
 * the stroke and never outgrows the shaft; the shaft stops inside the head
 * so its round cap doesn't poke through the tip. */
export function arrowGeometry(
	from: readonly [number, number],
	to: readonly [number, number],
	width: number,
	height: number,
	strokePx: number,
) {
	const x1 = from[0] * width;
	const y1 = from[1] * height;
	const x2 = to[0] * width;
	const y2 = to[1] * height;
	const length = Math.hypot(x2 - x1, y2 - y1);
	const headLength = Math.min(Math.max(strokePx * 4, 10), length * 0.6);
	const headHalfWidth = headLength * 0.6;
	const ux = length === 0 ? 1 : (x2 - x1) / length;
	const uy = length === 0 ? 0 : (y2 - y1) / length;
	const baseX = x2 - ux * headLength;
	const baseY = y2 - uy * headLength;
	const head: [number, number][] = [
		[x2, y2],
		[baseX - uy * headHalfWidth, baseY + ux * headHalfWidth],
		[baseX + uy * headHalfWidth, baseY - ux * headHalfWidth],
	];
	const shaftEnd: [number, number] = [x2 - ux * headLength * 0.7, y2 - uy * headLength * 0.7];
	return {
		shaft: [round2(x1), round2(y1), round2(shaftEnd[0]), round2(shaftEnd[1])] as const,
		head: head.map(([x, y]) => `${round2(x)},${round2(y)}`).join(" "),
	};
}

export const ANNOTATION_FONT_FAMILY = "Inter, ui-sans-serif, system-ui, -apple-system, sans-serif";
/** A dark halo under text keeps it legible on a bright frame. */
const TEXT_HALO = "rgba(0, 0, 0, 0.55)";
const LINE_HEIGHT = 1.2;

export function strokePx(shapeWidth: number, frameWidth: number) {
	return Math.max(1, round2(shapeWidth * frameWidth));
}

/** One SVG element. Attribute names are the DOM's camelCase props (React's
 * spelling); toSvg writes them kebab-cased. `lines` is a text element's
 * content, one tspan per line. */
export type SvgElement = {
	tag: "path" | "line" | "rect" | "ellipse" | "polygon" | "text";
	attrs: Record<string, string | number>;
	lines?: { text: string; x: number; dy: number }[];
};

/** The SVG elements that draw one shape on a `width`×`height` frame. */
export function shapeElements(shape: AnnotationShape, width: number, height: number): SvgElement[] {
	const ink = ANNOTATION_COLOR_HEX[shape.color];
	const stroke = (shapeWidth: number) => ({
		fill: "none",
		stroke: ink,
		strokeWidth: strokePx(shapeWidth, width),
		strokeLinecap: "round",
		strokeLinejoin: "round",
	});
	switch (shape.type) {
		case "pen":
			return [
				{ tag: "path", attrs: { d: penPathData(shape.points, width, height), ...stroke(shape.width) } },
			];
		case "line":
			return [
				{
					tag: "line",
					attrs: {
						x1: round2(shape.from[0] * width),
						y1: round2(shape.from[1] * height),
						x2: round2(shape.to[0] * width),
						y2: round2(shape.to[1] * height),
						...stroke(shape.width),
					},
				},
			];
		case "arrow": {
			const px = strokePx(shape.width, width);
			const { shaft, head } = arrowGeometry(shape.from, shape.to, width, height, px);
			return [
				{
					tag: "line",
					attrs: { x1: shaft[0], y1: shaft[1], x2: shaft[2], y2: shaft[3], ...stroke(shape.width) },
				},
				{
					tag: "polygon",
					attrs: {
						points: head,
						fill: ink,
						stroke: ink,
						strokeWidth: Math.max(1, round2(px / 2)),
						strokeLinejoin: "round",
					},
				},
			];
		}
		case "rect":
			return [
				{
					tag: "rect",
					attrs: {
						x: round2(shape.x * width),
						y: round2(shape.y * height),
						width: round2(shape.w * width),
						height: round2(shape.h * height),
						...stroke(shape.width),
					},
				},
			];
		case "ellipse":
			return [
				{
					tag: "ellipse",
					attrs: {
						cx: round2((shape.x + shape.w / 2) * width),
						cy: round2((shape.y + shape.h / 2) * height),
						rx: round2((shape.w / 2) * width),
						ry: round2((shape.h / 2) * height),
						...stroke(shape.width),
					},
				},
			];
		case "highlight":
			return [
				{
					tag: "rect",
					attrs: {
						x: round2(shape.x * width),
						y: round2(shape.y * height),
						width: round2(shape.w * width),
						height: round2(shape.h * height),
						fill: ink,
						fillOpacity: HIGHLIGHT_OPACITY,
					},
				},
			];
		case "text": {
			const fontSize = round2(shape.size * width);
			const x = round2(shape.at[0] * width);
			// The first baseline sits about one cap height below the top edge.
			const top = round2(shape.at[1] * height + fontSize * 0.9);
			return [
				{
					tag: "text",
					attrs: {
						x,
						y: top,
						fill: ink,
						fontSize,
						fontFamily: ANNOTATION_FONT_FAMILY,
						fontWeight: 600,
						stroke: TEXT_HALO,
						strokeWidth: Math.max(1, round2(fontSize / 8)),
						strokeLinejoin: "round",
						paintOrder: "stroke",
					},
					lines: shape.text
						.split("\n")
						.map((line, index) => ({ text: line, x, dy: index === 0 ? 0 : round2(fontSize * LINE_HEIGHT) })),
				},
			];
		}
	}
}

/** A shape's box in normalised coordinates (text is estimated from its
 * size: about 0.6em per character, 1.2em per line). */
export function shapeBounds(shape: AnnotationShape, aspect = 16 / 9) {
	const fromPoints = (points: readonly (readonly [number, number])[]) => {
		let minX = 1;
		let minY = 1;
		let maxX = 0;
		let maxY = 0;
		for (const [x, y] of points) {
			minX = Math.min(minX, x);
			minY = Math.min(minY, y);
			maxX = Math.max(maxX, x);
			maxY = Math.max(maxY, y);
		}
		return { x: minX, y: minY, w: Math.max(0, maxX - minX), h: Math.max(0, maxY - minY) };
	};
	switch (shape.type) {
		case "pen":
			return fromPoints(shape.points);
		case "line":
		case "arrow":
			return fromPoints([shape.from, shape.to]);
		case "rect":
		case "ellipse":
		case "highlight":
			return { x: shape.x, y: shape.y, w: shape.w, h: shape.h };
		case "text": {
			const lines = shape.text.split("\n");
			const longest = Math.max(...lines.map((line) => line.length));
			// Size is a fraction of the width; heights are fractions of the height.
			const w = Math.min(1 - shape.at[0], longest * shape.size * 0.6);
			const h = Math.min(1 - shape.at[1], lines.length * shape.size * LINE_HEIGHT * aspect);
			return { x: shape.at[0], y: shape.at[1], w, h };
		}
	}
}

function escapeXml(value: string) {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&apos;");
}

const kebab = (name: string) => name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

function serialiseElement(element: SvgElement) {
	const attrs = Object.entries(element.attrs)
		.map(([name, value]) => ` ${kebab(name)}="${escapeXml(String(value))}"`)
		.join("");
	if (element.tag !== "text") return `<${element.tag}${attrs}/>`;
	const spans = (element.lines ?? [])
		.map((line) => `<tspan x="${line.x}" dy="${line.dy}">${escapeXml(line.text)}</tspan>`)
		.join("");
	return `<text${attrs}>${spans}</text>`;
}

/** A standalone SVG document of the annotation on a `width`×`height` frame
 * (transparent background), to composite over the frame or rasterise. */
export function toSvg(annotation: Annotation, width: number, height: number) {
	const w = Math.max(1, Math.round(width));
	const h = Math.max(1, Math.round(height));
	const body = annotation.shapes
		.flatMap((shape) => shapeElements(shape, w, h))
		.map(serialiseElement)
		.join("");
	return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${body}</svg>`;
}
