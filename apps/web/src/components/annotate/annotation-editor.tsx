import {
	type ReactNode,
	type PointerEvent as ReactPointerEvent,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import { PencilSimpleIcon } from "#/components/icons/icons.tsx";
import { Input } from "#/components/ui/input.tsx";
import { type Shortcut, useShortcuts } from "#/lib/shortcuts.ts";
import { cn } from "#/lib/utils.ts";
import {
	ANNOTATION_VERSION,
	type Annotation,
	type AnnotationColor,
	type AnnotationShape,
	annotationBytes,
	DEFAULT_STROKE_WIDTH,
	DEFAULT_TEXT_SIZE,
	MAX_ANNOTATION_BYTES,
	MAX_SHAPES,
	MAX_TEXT_LENGTH,
	shapeBounds,
	simplifyPathToFit,
} from "#shared/annotations.ts";
import { AnnotationToolbar, SWATCHES } from "./annotation-toolbar.tsx";
import { AnnotationShapes } from "./annotation-view.tsx";
import {
	boxBetween,
	constrainAngle,
	constrainSquare,
	hitTest,
	normalise,
	type Px,
	type Rect,
	translateShape,
} from "./geometry.ts";
import { type AnnotateTool, TOOLS } from "./tools.tsx";

/* The drawing surface: an SVG laid exactly over the picture (`rect`, in
   the editor's own box, which covers the whole stage), with its toolbar
   portalled into `toolbarSlot`, the player's control-bar row, so nothing
   floats over the picture. Without a slot (the kitchen) the toolbar sits under the surface.

   The mode is unmistakable: a 2px ring traces the frame and a label in its
   top-left corner says what is happening ("Drawing on 00:12:11"), with a
   one-line hint until the first shape. Every change goes out through
   `onChange` as it happens, so the drawing is part of the comment's draft
   from the first stroke and no exit can lose it.
   Pointer events drive every tool, so mouse, touch and pencil all draw;
   pressure is ignored, so a stroke is one width. Shift constrains lines
   and arrows to 45° and boxes to squares and circles.

   Keys, while drawing, are the keymap's "Drawing" group (lib/shortcuts.ts;
   never while typing in a field): V select · P pen · A arrow · L line ·
   R box · O ellipse · H highlight · T text · 1–5 colour · ⌘Z undo ·
   ⇧⌘Z redo · ⌫ delete the selected shape · Esc or D done. */

/** Pen strokes are simplified to within this many screen pixels. */
const PEN_TOLERANCE_PX = 0.75;
/** A drag shorter than this is a click, not a shape. */
const MIN_DRAG_PX = 3;

/* The last tool and colour, so drawing again picks up where you left off. */
let lastTool: AnnotateTool = "pen";
let lastColor: AnnotationColor = "red";

type History = { past: AnnotationShape[][]; present: AnnotationShape[]; future: AnnotationShape[][] };

function useShapeHistory(initial: readonly AnnotationShape[]) {
	const [history, setHistory] = useState<History>(() => ({ past: [], present: [...initial], future: [] }));
	const commit = useCallback((next: AnnotationShape[]) => {
		setHistory(({ past, present }) => ({ past: [...past, present].slice(-100), present: next, future: [] }));
	}, []);
	const undo = useCallback(() => {
		setHistory((state) => {
			const previous = state.past.at(-1);
			if (!previous) return state;
			return { past: state.past.slice(0, -1), present: previous, future: [state.present, ...state.future] };
		});
	}, []);
	const redo = useCallback(() => {
		setHistory((state) => {
			const [next, ...rest] = state.future;
			if (!next) return state;
			return { past: [...state.past, state.present], present: next, future: rest };
		});
	}, []);
	return {
		shapes: history.present,
		canUndo: history.past.length > 0,
		canRedo: history.future.length > 0,
		commit,
		undo,
		redo,
	};
}

type Drag =
	| { kind: "draw"; pointerId: number; tool: AnnotateTool; anchor: Px; points: Px[] }
	| { kind: "move"; pointerId: number; index: number; anchor: Px; moved: boolean };

/** The shape a drag from `anchor` to `to` draws with `tool`, or null when it's too small. */
function shapeFromDrag(
	tool: AnnotateTool,
	color: AnnotationColor,
	anchor: Px,
	to: Px,
	points: Px[],
	constrain: boolean,
	width: number,
	height: number,
): AnnotationShape | null {
	switch (tool) {
		case "pen": {
			const simplified = simplifyPathToFit(points, PEN_TOLERANCE_PX);
			const normalised = simplified.map((point) => normalise(point, width, height));
			return { type: "pen", color, width: DEFAULT_STROKE_WIDTH, points: normalised };
		}
		case "line":
		case "arrow": {
			const end = constrain ? constrainAngle(anchor, to) : to;
			if (Math.hypot(end[0] - anchor[0], end[1] - anchor[1]) < MIN_DRAG_PX) return null;
			return {
				type: tool,
				color,
				width: DEFAULT_STROKE_WIDTH,
				from: normalise(anchor, width, height),
				to: normalise(end, width, height),
			};
		}
		case "rect":
		case "ellipse":
		case "highlight": {
			const corner = constrain ? constrainSquare(anchor, to) : to;
			const box = boxBetween(anchor, corner, width, height);
			if (box.w < MIN_DRAG_PX || box.h < MIN_DRAG_PX) return null;
			const [x, y] = normalise([box.x, box.y], width, height);
			const [right, bottom] = normalise([box.x + box.w, box.y + box.h], width, height);
			const fields = { color, x, y, w: Math.max(0, right - x), h: Math.max(0, bottom - y) };
			return tool === "highlight"
				? { type: "highlight", ...fields }
				: { type: tool, width: DEFAULT_STROKE_WIDTH, ...fields };
		}
		default:
			return null;
	}
}

/** The shapes as an annotation, or null when there are none. */
export function toAnnotation(shapes: readonly AnnotationShape[]): Annotation | null {
	return shapes.length > 0 ? { v: ANNOTATION_VERSION, shapes: [...shapes] } : null;
}

export function AnnotationEditor({
	rect,
	initialShapes,
	onDone,
	onChange,
	onDiscard,
	label,
	hint,
	toolbarSlot,
	className,
}: {
	/** The picture's box inside the editor's own box, in pixels. */
	rect: Rect;
	initialShapes: readonly AnnotationShape[];
	onDone: (shapes: AnnotationShape[]) => void;
	/** Every committed change (a shape added, moved, recoloured, undone). */
	onChange?: (shapes: AnnotationShape[]) => void;
	/** Throws the drawing away and leaves; unset, the key clears the shapes instead. */
	onDiscard?: () => void;
	/** The frame's corner label, e.g. "Drawing on 00:12:11". */
	label?: string;
	/** Under the label until the first shape. */
	hint?: string;
	/** Where the toolbar renders: the control bar's row. */
	toolbarSlot?: HTMLElement | null;
	className?: string;
}) {
	const { shapes, canUndo, canRedo, commit, undo, redo } = useShapeHistory(initialShapes);
	const [tool, setToolState] = useState<AnnotateTool>(lastTool);
	const [color, setColorState] = useState<AnnotationColor>(lastColor);
	const [selected, setSelected] = useState<number | null>(null);
	const [draft, setDraft] = useState<AnnotationShape | null>(null);
	const [preview, setPreview] = useState<AnnotationShape[] | null>(null);
	const [textEntry, setTextEntry] = useState<{ at: Px; value: string } | null>(null);
	const surfaceRef = useRef<SVGSVGElement>(null);
	const drag = useRef<Drag | null>(null);
	const { width, height } = rect;
	const selectedShape = selected === null ? undefined : shapes[selected];

	const setTool = useCallback((next: AnnotateTool) => {
		lastTool = next;
		setToolState(next);
		if (next !== "select") setSelected(null);
	}, []);

	const addShape = useCallback(
		(shape: AnnotationShape) => {
			if (shapes.length >= MAX_SHAPES) {
				toast.error(`A drawing holds up to ${MAX_SHAPES} shapes.`);
				return;
			}
			const next = [...shapes, shape];
			if (annotationBytes({ v: ANNOTATION_VERSION, shapes: next }) > MAX_ANNOTATION_BYTES) {
				toast.error("This drawing is at its size limit. Undo a long stroke or two to add more.");
				return;
			}
			commit(next);
		},
		[shapes, commit],
	);

	const deleteSelected = useCallback(() => {
		if (selected === null || !shapes[selected]) return;
		commit(shapes.filter((_, index) => index !== selected));
		setSelected(null);
	}, [selected, shapes, commit]);

	const setColor = (next: AnnotationColor) => {
		lastColor = next;
		setColorState(next);
		if (selected !== null && shapes[selected])
			commit(shapes.map((shape, index) => (index === selected ? { ...shape, color: next } : shape)));
	};

	/* The open text box. Mirrored in a ref so Enter, blur and Done commit it once. */
	const textRef = useRef<{ at: Px; value: string } | null>(null);
	textRef.current = textEntry;
	const takeText = useCallback((): AnnotationShape | null => {
		const entry = textRef.current;
		textRef.current = null;
		setTextEntry(null);
		const text = entry?.value.trim();
		if (!entry || !text) return null;
		return {
			type: "text",
			color,
			at: normalise(entry.at, width, height),
			text: text.slice(0, MAX_TEXT_LENGTH),
			size: DEFAULT_TEXT_SIZE,
		};
	}, [color, width, height]);
	const commitText = useCallback(() => {
		const shape = takeText();
		if (shape) addShape(shape);
	}, [takeText, addShape]);

	/* Out to the draft on every committed change (not on mount). */
	const onChangeRef = useRef(onChange);
	onChangeRef.current = onChange;
	const reported = useRef(shapes);
	useEffect(() => {
		if (reported.current === shapes) return;
		reported.current = shapes;
		onChangeRef.current?.(shapes);
	}, [shapes]);

	const done = useCallback(() => {
		const pending = takeText();
		onDone(pending ? [...shapes, pending] : shapes);
	}, [onDone, shapes, takeText]);

	// Take focus from the comment box, so the tool keys reach the surface.
	useEffect(() => {
		surfaceRef.current?.focus({ preventScroll: true });
	}, []);

	const drawingKeys: Shortcut[] = [
		...TOOLS.map(({ tool: value, label, shortcut }) => ({
			id: `drawing.tool.${value}`,
			label,
			keys: shortcut,
			group: "Drawing" as const,
			run: () => setTool(value),
		})),
		...SWATCHES.map((swatch, index) => ({
			id: `drawing.colour.${swatch}`,
			label: `Colour ${index + 1}`,
			keys: String(index + 1),
			group: "Drawing" as const,
			run: () => setColor(swatch),
		})),
		{ id: "drawing.undo", label: "Undo", keys: "Mod+Z", group: "Drawing", run: undo },
		{ id: "drawing.redo", label: "Redo", keys: ["Shift+Mod+Z", "Mod+Y"], group: "Drawing", run: redo },
		{
			id: "drawing.delete",
			label: "Delete the selected shape",
			keys: ["Backspace", "Delete"],
			group: "Drawing",
			run: deleteSelected,
		},
		{ id: "drawing.done", label: "Done drawing", keys: ["Escape", "D"], group: "Drawing", run: done },
	];
	useShortcuts(drawingKeys);

	const localPoint = (event: ReactPointerEvent | PointerEvent): Px => {
		const box = surfaceRef.current?.getBoundingClientRect();
		if (!box) return [0, 0];
		return [
			Math.min(width, Math.max(0, event.clientX - box.left)),
			Math.min(height, Math.max(0, event.clientY - box.top)),
		];
	};

	const onPointerDown = (event: ReactPointerEvent<SVGSVGElement>) => {
		if (drag.current || (event.pointerType === "mouse" && event.button !== 0)) return;
		const point = localPoint(event);
		if (tool === "text") {
			event.preventDefault();
			if (textEntry) commitText();
			setTextEntry({ at: point, value: "" });
			return;
		}
		event.currentTarget.setPointerCapture(event.pointerId);
		if (tool === "select") {
			const index = hitTest(shapes, point, width, height, event.pointerType === "mouse" ? 6 : 14);
			setSelected(index === -1 ? null : index);
			if (index !== -1)
				drag.current = { kind: "move", pointerId: event.pointerId, index, anchor: point, moved: false };
			return;
		}
		setSelected(null);
		drag.current = { kind: "draw", pointerId: event.pointerId, tool, anchor: point, points: [point] };
		setDraft(shapeFromDrag(tool, color, point, point, [point], false, width, height));
	};

	const onPointerMove = (event: ReactPointerEvent<SVGSVGElement>) => {
		const current = drag.current;
		if (!current || current.pointerId !== event.pointerId) return;
		const point = localPoint(event);
		if (current.kind === "move") {
			const original = shapes[current.index];
			if (!original) return;
			const dx = (point[0] - current.anchor[0]) / width;
			const dy = (point[1] - current.anchor[1]) / height;
			current.moved ||= Math.hypot(point[0] - current.anchor[0], point[1] - current.anchor[1]) >= MIN_DRAG_PX;
			if (!current.moved) return;
			const moved = translateShape(original, dx, dy, width / height);
			setPreview(shapes.map((shape, index) => (index === current.index ? moved : shape)));
			return;
		}
		if (current.tool === "pen") {
			// Coalesced events keep fast strokes smooth on high-rate pointers.
			const events = event.nativeEvent.getCoalescedEvents?.() ?? [];
			for (const sample of events.length > 0 ? events : [event.nativeEvent])
				current.points.push(localPoint(sample));
		}
		setDraft(
			shapeFromDrag(
				current.tool,
				color,
				current.anchor,
				point,
				current.points,
				event.shiftKey,
				width,
				height,
			),
		);
	};

	const endDrag = (event: ReactPointerEvent<SVGSVGElement>, cancelled: boolean) => {
		const current = drag.current;
		if (!current || current.pointerId !== event.pointerId) return;
		drag.current = null;
		if (current.kind === "move") {
			if (!cancelled && preview) commit(preview);
			setPreview(null);
			return;
		}
		setDraft(null);
		if (cancelled) return;
		const shape = shapeFromDrag(
			current.tool,
			color,
			current.anchor,
			localPoint(event),
			current.points,
			event.shiftKey,
			width,
			height,
		);
		if (shape) addShape(shape);
	};

	const shown = preview ?? shapes;
	const selection = selected !== null ? shown[selected] : undefined;
	const selectionBox = selection ? shapeBounds(selection, width / height) : null;

	return (
		<div data-slot="annotation-editor" className={cn("pointer-events-none absolute inset-0", className)}>
			{/* The mode's frame: a ring on the picture's edge. */}
			<div
				aria-hidden
				data-slot="annotation-ring"
				className="absolute ring-2 ring-info ring-inset transition-opacity duration-(--duration-fast) ease-out starting:opacity-0"
				style={{ left: rect.x, top: rect.y, width, height }}
			/>
			<svg
				ref={surfaceRef}
				tabIndex={-1}
				role="application"
				aria-label="Drawing surface"
				aria-roledescription="drawing surface"
				className={cn(
					"pointer-events-auto absolute touch-none overflow-visible outline-none select-none",
					tool === "select" ? "cursor-default" : tool === "text" ? "cursor-text" : "cursor-crosshair",
				)}
				style={{ left: rect.x, top: rect.y, width, height }}
				width={width}
				height={height}
				onPointerDown={onPointerDown}
				onPointerMove={onPointerMove}
				onPointerUp={(event) => endDrag(event, false)}
				onPointerCancel={(event) => endDrag(event, true)}
			>
				{width > 0 && height > 0 ? (
					<>
						<AnnotationShapes shapes={shown} width={width} height={height} />
						{draft ? <AnnotationShapes shapes={[draft]} width={width} height={height} /> : null}
						{selectionBox ? (
							<rect
								x={selectionBox.x * width - 5}
								y={selectionBox.y * height - 5}
								width={selectionBox.w * width + 10}
								height={selectionBox.h * height + 10}
								fill="none"
								strokeWidth={1.5}
								strokeDasharray="4 3"
								style={{ stroke: "var(--key-white)" }}
								pointerEvents="none"
							/>
						) : null}
					</>
				) : null}
			</svg>
			{textEntry ? (
				<div
					className="pointer-events-auto absolute"
					style={{ left: rect.x + textEntry.at[0], top: rect.y + textEntry.at[1] }}
				>
					<Input
						autoFocus
						visualSize="sm"
						aria-label="Text on the frame"
						placeholder="Type, then press Enter"
						maxLength={MAX_TEXT_LENGTH}
						value={textEntry.value}
						className="w-56"
						onChange={(event) => {
							const value = event.target.value;
							setTextEntry((entry) => (entry ? { ...entry, value } : entry));
						}}
						onBlur={commitText}
						onKeyDown={(event) => {
							if (event.nativeEvent.isComposing) return;
							if (event.key === "Enter") {
								event.preventDefault();
								commitText();
								surfaceRef.current?.focus({ preventScroll: true });
							} else if (event.key === "Escape") {
								event.preventDefault();
								event.stopPropagation();
								setTextEntry(null);
								surfaceRef.current?.focus({ preventScroll: true });
							}
						}}
					/>
				</div>
			) : null}
			{label ? (
				<div
					data-slot="annotation-label"
					className="absolute flex flex-col items-start gap-1 transition-opacity duration-(--duration-fast) ease-out starting:opacity-0"
					style={{ left: rect.x + 8, top: rect.y + 8, maxWidth: Math.max(0, width - 16) }}
				>
					<output className="inline-flex h-6 items-center gap-1.5 rounded-sm bg-info px-2 text-mini font-medium text-white">
						<PencilSimpleIcon aria-hidden className="size-3" />
						{label}
					</output>
					{hint && shapes.length === 0 ? (
						<span className="rounded-sm bg-black/70 px-2 py-1 text-mini text-white">{hint}</span>
					) : null}
				</div>
			) : null}
			{toolbarSlot === undefined || toolbarSlot
				? renderToolbar(
						<AnnotationToolbar
							tool={tool}
							color={selectedShape?.color ?? color}
							canUndo={canUndo}
							canRedo={canRedo}
							canDiscard={onDiscard !== undefined || shapes.length > 0}
							onToolChange={setTool}
							onColorChange={setColor}
							onUndo={undo}
							onRedo={redo}
							onDiscard={
								onDiscard ??
								(() => {
									commit([]);
									setSelected(null);
								})
							}
							onDone={done}
							className={
								toolbarSlot ? undefined : "pointer-events-auto absolute inset-x-0 bottom-0 bg-black/60"
							}
						/>,
						toolbarSlot ?? null,
					)
				: null}
		</div>
	);
}

function renderToolbar(toolbar: ReactNode, slot: HTMLElement | null) {
	return slot ? createPortal(toolbar, slot) : toolbar;
}
