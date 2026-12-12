import { describe, expect, test } from "vitest";
import {
	type Annotation,
	type AnnotationShape,
	annotationBytes,
	annotationSchema,
	annotationVisibleAt,
	MAX_ANNOTATION_BYTES,
	MAX_PEN_POINTS,
	MAX_SHAPES,
	parseAnnotation,
	shapeElements,
	simplifyPath,
	simplifyPathToFit,
	toSvg,
} from "#shared/annotations.ts";
import { constrainAngle, constrainSquare, containRect, hitTest, translateShape } from "./geometry.ts";

/* Pure tests: no DOM, no Worker. They cover the annotation format
   (shared/annotations.ts) and the drawing surface's maths (geometry.ts). */

const rect = (overrides: Partial<Extract<AnnotationShape, { type: "rect" }>> = {}): AnnotationShape => ({
	type: "rect",
	color: "red",
	width: 0.004,
	x: 0.1,
	y: 0.1,
	w: 0.2,
	h: 0.2,
	...overrides,
});

const annotation = (shapes: AnnotationShape[], extra: Partial<Annotation> = {}): Annotation => ({
	v: 1,
	shapes,
	...extra,
});

describe("annotation schema", () => {
	test("accepts every shape type", () => {
		const every: AnnotationShape[] = [
			{
				type: "pen",
				color: "yellow",
				width: 0.004,
				points: [
					[0.1, 0.1],
					[0.2, 0.25],
				],
			},
			{
				type: "arrow",
				color: "green",
				width: 0.004,
				from: [0.1, 0.9],
				to: [0.4, 0.5],
				label: "the boom mic",
			},
			{ type: "line", color: "blue", width: 0.002, from: [0, 0], to: [1, 1] },
			rect(),
			{ type: "ellipse", color: "white", width: 0.004, x: 0.5, y: 0.5, w: 0.5, h: 0.5 },
			{ type: "highlight", color: "accent", x: 0, y: 0.8, w: 1, h: 0.2 },
			{ type: "text", color: "red", at: [0.05, 0.05], text: "Too dark", size: 0.03 },
		];
		const parsed = annotationSchema.safeParse(annotation(every, { range: { start: 1, end: 2.5 } }));
		expect(parsed.success).toBe(true);
	});

	test("rejects coordinates off the frame, a box that runs off it and unknown colours", () => {
		expect(parseAnnotation(annotation([rect({ x: 1.2 })]))).toBeNull();
		expect(parseAnnotation(annotation([rect({ x: 0.9, w: 0.3 })]))).toBeNull();
		expect(
			parseAnnotation(annotation([{ ...rect(), color: "pink" } as unknown as AnnotationShape])),
		).toBeNull();
		expect(parseAnnotation({ v: 2, shapes: [rect()] })).toBeNull();
		expect(parseAnnotation(annotation([]))).toBeNull();
	});

	test("rejects a range that ends before it starts", () => {
		expect(parseAnnotation(annotation([rect()], { range: { start: 3, end: 2 } }))).toBeNull();
		expect(parseAnnotation(annotation([rect()], { range: { start: 2, end: 2 } }))).not.toBeNull();
	});

	test(`holds at most ${MAX_SHAPES} shapes`, () => {
		expect(parseAnnotation(annotation(Array.from({ length: MAX_SHAPES }, () => rect())))).not.toBeNull();
		expect(parseAnnotation(annotation(Array.from({ length: MAX_SHAPES + 1 }, () => rect())))).toBeNull();
	});

	test(`holds at most ${MAX_PEN_POINTS} points per pen stroke`, () => {
		const pen = (count: number): AnnotationShape => ({
			type: "pen",
			color: "red",
			width: 0.004,
			points: Array.from({ length: count }, (_, index) => [index / count, 0.5] as [number, number]),
		});
		expect(annotationSchema.safeParse(annotation([pen(MAX_PEN_POINTS)])).success).toBe(true);
		expect(annotationSchema.safeParse(annotation([pen(MAX_PEN_POINTS + 1)])).success).toBe(false);
	});

	test(`is at most ${MAX_ANNOTATION_BYTES} bytes as JSON`, () => {
		// 40 long strokes stay under the shape and point limits but not the byte limit.
		const strokes: AnnotationShape[] = Array.from({ length: 40 }, () => ({
			type: "pen",
			color: "red",
			width: 0.004,
			points: Array.from({ length: 200 }, (_, index) => [0.1234 + index / 1000, 0.5678] as [number, number]),
		}));
		const big = annotation(strokes);
		expect(annotationBytes(big)).toBeGreaterThan(MAX_ANNOTATION_BYTES);
		const result = annotationSchema.safeParse(big);
		expect(result.success).toBe(false);
		expect(result.error?.issues[0]?.message).toContain("limit");
	});

	test("strips unknown keys", () => {
		const parsed = parseAnnotation({ ...annotation([rect()]), extra: true });
		expect(parsed).not.toBeNull();
		expect(parsed && "extra" in parsed).toBe(false);
	});
});

describe("visibility", () => {
	const drawing = annotation([rect()]);
	test("a single-frame annotation shows from half a frame before to the hold after", () => {
		const frame = 1 / 25;
		expect(annotationVisibleAt(drawing, 10, 10, { frameSeconds: frame })).toBe(true);
		expect(annotationVisibleAt(drawing, 10, 10 - frame / 4, { frameSeconds: frame })).toBe(true);
		expect(annotationVisibleAt(drawing, 10, 10 - frame, { frameSeconds: frame })).toBe(false);
		expect(annotationVisibleAt(drawing, 10, 10.4, { frameSeconds: frame })).toBe(true);
		expect(annotationVisibleAt(drawing, 10, 10.6, { frameSeconds: frame })).toBe(false);
	});
	test("a ranged annotation shows through its range only", () => {
		const ranged = annotation([rect()], { range: { start: 4, end: 8 } });
		expect(annotationVisibleAt(ranged, 4, 3.9)).toBe(false);
		expect(annotationVisibleAt(ranged, 4, 6)).toBe(true);
		expect(annotationVisibleAt(ranged, 4, 8)).toBe(true);
		expect(annotationVisibleAt(ranged, 4, 8.1)).toBe(false);
	});
});

describe("containRect (the picture inside the player)", () => {
	test("a 16:9 video in a 16:9 box fills it", () => {
		expect(containRect(1600, 900, 1920, 1080)).toEqual({ x: 0, y: 0, width: 1600, height: 900 });
	});
	test("a 2.39:1 video in a 16:9 box is letterboxed: bars above and below", () => {
		const box = containRect(1600, 900, 2390, 1000);
		expect(box.x).toBe(0);
		expect(box.width).toBe(1600);
		expect(box.height).toBeCloseTo(1600 / 2.39, 6);
		expect(box.y).toBeCloseTo((900 - 1600 / 2.39) / 2, 6);
	});
	test("a 9:16 video in a 16:9 box is pillarboxed: bars at the sides", () => {
		const box = containRect(1600, 900, 1080, 1920);
		expect(box.y).toBe(0);
		expect(box.height).toBe(900);
		expect(box.width).toBeCloseTo(900 * (1080 / 1920), 6);
		expect(box.x).toBeCloseTo((1600 - 900 * (1080 / 1920)) / 2, 6);
	});
	test("a 4:3 video in a full-screen 16:10 box", () => {
		const box = containRect(1920, 1200, 640, 480);
		expect(box).toEqual({ x: 160, y: 0, width: 1600, height: 1200 });
	});
	test("unknown media dimensions fill the box; an empty box is empty", () => {
		expect(containRect(800, 450, 0, 0)).toEqual({ x: 0, y: 0, width: 800, height: 450 });
		expect(containRect(0, 450, 1920, 1080)).toEqual({ x: 0, y: 0, width: 0, height: 0 });
	});
});

describe("simplifyPath (Ramer–Douglas–Peucker)", () => {
	test("drops points on a straight line, keeps the ends", () => {
		const line = Array.from({ length: 50 }, (_, index) => [index, index * 2] as const);
		expect(simplifyPath(line, 0.5)).toEqual([
			[0, 0],
			[49, 98],
		]);
	});
	test("keeps a corner beyond the tolerance and drops wobble within it", () => {
		const path = [
			[0, 0],
			[5, 0.2],
			[10, 0],
			[10, 5],
			[10.1, 7],
			[10, 10],
		] as const;
		expect(simplifyPath(path, 0.5)).toEqual([
			[0, 0],
			[10, 0],
			[10, 10],
		]);
	});
	test("keeps paths of one or two points as they are", () => {
		expect(simplifyPath([[1, 1]] as const, 1)).toEqual([[1, 1]]);
		expect(
			simplifyPath(
				[
					[1, 1],
					[2, 2],
				] as const,
				1,
			),
		).toHaveLength(2);
	});
	test("fits a long noisy stroke under the point limit", () => {
		const noisy = Array.from(
			{ length: 10_000 },
			(_, index) => [index, Math.sin(index / 3) * 40 + (index % 2)] as [number, number],
		);
		const fitted = simplifyPathToFit(noisy, 0.1, MAX_PEN_POINTS);
		expect(fitted.length).toBeLessThanOrEqual(MAX_PEN_POINTS);
		expect(fitted[0]).toEqual(noisy[0]);
		expect(fitted.at(-1)).toEqual(noisy.at(-1));
	});
});

describe("toSvg", () => {
	test("renders every shape type at the frame size", () => {
		const svg = toSvg(
			annotation([
				{
					type: "pen",
					color: "red",
					width: 0.005,
					points: [
						[0, 0],
						[0.5, 0.5],
						[1, 0],
					],
				},
				{ type: "arrow", color: "green", width: 0.004, from: [0.1, 0.9], to: [0.4, 0.5] },
				{ type: "line", color: "blue", width: 0.004, from: [0, 1], to: [1, 1] },
				rect(),
				{ type: "ellipse", color: "white", width: 0.004, x: 0.5, y: 0.5, w: 0.5, h: 0.5 },
				{ type: "highlight", color: "yellow", x: 0, y: 0, w: 0.5, h: 0.5 },
				{ type: "text", color: "accent", at: [0.1, 0.1], text: "Line one\nLine two", size: 0.05 },
			]),
			1000,
			500,
		);
		expect(
			svg.startsWith(
				'<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="500" viewBox="0 0 1000 500">',
			),
		).toBe(true);
		// The pen: smoothed through the midpoint, stroked 0.5% of the width.
		expect(svg).toContain(
			'<path d="M0 0Q500 250 750 125L1000 0" fill="none" stroke="#f4514f" stroke-width="5"',
		);
		// The arrow: a shaft and a filled head with its tip on `to`.
		expect(svg).toMatch(/<polygon points="400,250 [^"]+" fill="#70d66e"/);
		expect(svg).toContain('<line x1="0" y1="500" x2="1000" y2="500"');
		expect(svg).toContain(
			'<rect x="100" y="50" width="200" height="100" fill="none" stroke="#f4514f" stroke-width="4"',
		);
		expect(svg).toContain('<ellipse cx="750" cy="375" rx="250" ry="125"');
		expect(svg).toContain('<rect x="0" y="0" width="500" height="250" fill="#fbd530" fill-opacity="0.3"/>');
		expect(svg).toContain('font-size="50"');
		expect(svg).toContain('<tspan x="100" dy="0">Line one</tspan><tspan x="100" dy="60">Line two</tspan>');
		expect(svg).toContain('paint-order="stroke"');
		expect(svg.endsWith("</svg>")).toBe(true);
	});

	test("escapes text", () => {
		const svg = toSvg(
			annotation([{ type: "text", color: "red", at: [0, 0], text: `<b>"&'</b>`, size: 0.03 }]),
			100,
			100,
		);
		expect(svg).toContain("&lt;b&gt;&quot;&amp;&apos;&lt;/b&gt;");
		expect(svg).not.toContain("<b>");
	});

	test("matches the elements the web renderer draws", () => {
		const shape = rect({ x: 0.25, y: 0.5, w: 0.5, h: 0.25 });
		const [element] = shapeElements(shape, 800, 400);
		expect(element?.tag).toBe("rect");
		expect(element?.attrs).toMatchObject({ x: 200, y: 200, width: 400, height: 100, strokeWidth: 3.2 });
		expect(toSvg(annotation([shape]), 800, 400)).toContain('<rect x="200" y="200" width="400" height="100"');
	});
});

describe("drawing maths", () => {
	test("Shift snaps a line to the nearest 45° and keeps its length", () => {
		const [x, y] = constrainAngle([0, 0], [10, 1]);
		expect(x).toBeCloseTo(Math.hypot(10, 1), 6);
		expect(y).toBeCloseTo(0, 6);
		const [dx, dy] = constrainAngle([0, 0], [10, 9]);
		expect(dx).toBeCloseTo(dy, 6);
	});
	test("Shift makes a square toward the pointer", () => {
		expect(constrainSquare([10, 10], [30, 15])).toEqual([30, 30]);
		expect(constrainSquare([10, 10], [0, 30])).toEqual([-10, 30]);
	});
	test("hit testing finds the topmost shape and strokes within tolerance", () => {
		const shapes: AnnotationShape[] = [
			rect({ x: 0, y: 0, w: 0.5, h: 0.5 }),
			{ type: "line", color: "red", width: 0.004, from: [0, 0.75], to: [1, 0.75] },
			rect({ x: 0.25, y: 0.25, w: 0.5, h: 0.5 }),
		];
		expect(hitTest(shapes, [300, 150], 800, 400)).toBe(2);
		expect(hitTest(shapes, [50, 50], 800, 400)).toBe(0);
		expect(hitTest(shapes, [100, 304], 800, 400)).toBe(1);
		expect(hitTest(shapes, [100, 340], 800, 400)).toBe(-1);
	});
	test("moving a shape keeps it on the frame", () => {
		const moved = translateShape(rect({ x: 0.7, y: 0.1, w: 0.2, h: 0.2 }), 0.5, -0.5);
		expect(moved).toMatchObject({ x: 0.8, y: 0 });
	});
});
