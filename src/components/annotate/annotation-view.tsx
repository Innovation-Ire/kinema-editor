import { createElement, useLayoutEffect, useRef, useState } from "react";
import { cn } from "#/lib/utils.ts";
import { type Annotation, type AnnotationShape, shapeElements } from "#shared/annotations.ts";

/* The read-only renderer. Every shape goes through shapeElements, the same
   elements toSvg writes, so what reviewers see is what a server or agent
   renders. */

/** The shapes as SVG elements on a `width`×`height` picture (pixels). */
export function AnnotationShapes({
	shapes,
	width,
	height,
}: {
	shapes: readonly AnnotationShape[];
	width: number;
	height: number;
}) {
	return shapes.flatMap((shape, index) =>
		shapeElements(shape, width, height).map((element, part) => {
			// Shapes are positional: the list only grows, shrinks or reorders through history.
			const key = `${index}-${part}`;
			if (element.tag !== "text") return createElement(element.tag, { key, ...element.attrs });
			return createElement(
				"text",
				{ key, ...element.attrs },
				element.lines?.map((line, lineIndex) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: lines of one text never reorder
					<tspan key={lineIndex} x={line.x} dy={line.dy}>
						{line.text}
					</tspan>
				)),
			);
		}),
	);
}

/** The size of an element, kept current. */
export function useElementSize<T extends Element>() {
	const ref = useRef<T>(null);
	const [size, setSize] = useState({ width: 0, height: 0 });
	useLayoutEffect(() => {
		const element = ref.current;
		if (!element) return;
		const measure = () => {
			const box = element.getBoundingClientRect();
			setSize((current) =>
				current.width === box.width && current.height === box.height
					? current
					: { width: box.width, height: box.height },
			);
		};
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		return () => observer.disconnect();
	}, []);
	return [ref, size] as const;
}

/** One or more annotations drawn over whatever box it fills (position it
 * over the picture). Never takes the pointer. */
export function AnnotationView({
	annotations,
	className,
	label = "Drawing on the frame",
}: {
	annotations: readonly Annotation[];
	className?: string;
	label?: string;
}) {
	const [ref, { width, height }] = useElementSize<SVGSVGElement>();
	return (
		<svg
			ref={ref}
			role="img"
			aria-label={label}
			data-slot="annotation-view"
			className={cn("pointer-events-none absolute inset-0 size-full overflow-visible", className)}
			viewBox={width > 0 && height > 0 ? `0 0 ${width} ${height}` : undefined}
		>
			{width > 0 && height > 0
				? annotations.map((annotation, index) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: a static stack, redrawn whole
						<g key={index}>
							<AnnotationShapes shapes={annotation.shapes} width={width} height={height} />
						</g>
					))
				: null}
		</svg>
	);
}
