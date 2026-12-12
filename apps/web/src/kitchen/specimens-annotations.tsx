import { type ReactNode, useState } from "react";
import { AnnotationEditor, toAnnotation } from "#/components/annotate/annotation-editor.tsx";
import { AnnotationToolbar } from "#/components/annotate/annotation-toolbar.tsx";
import { AnnotationView, useElementSize } from "#/components/annotate/annotation-view.tsx";
import { containRect } from "#/components/annotate/geometry.ts";
import { Button } from "#/components/ui/button.tsx";
import { cn } from "#/lib/utils.ts";
import { type Annotation, type AnnotationShape, toSvg } from "#shared/annotations.ts";
import { Row, Specimen } from "./specimen.tsx";

/* Stream B, annotations: drawings on a frame (shared/annotations.ts). A
   stand-in frame, so the kitchen needs no stream. The frame and the sample
   drawing are the other stream B specimens' too (specimens-player.tsx,
   specimens-review.tsx). */

const SAMPLE_SHAPES: { name: string; shape: AnnotationShape }[] = [
	{
		name: "pen",
		shape: {
			type: "pen",
			color: "yellow",
			width: 0.006,
			points: [
				[0.36, 0.38],
				[0.44, 0.3],
				[0.58, 0.32],
				[0.64, 0.46],
				[0.6, 0.62],
				[0.46, 0.66],
				[0.37, 0.56],
				[0.36, 0.42],
				[0.4, 0.35],
			],
		},
	},
	{
		name: "arrow",
		shape: {
			type: "arrow",
			color: "red",
			width: 0.006,
			from: [0.12, 0.85],
			to: [0.38, 0.6],
			label: "subject",
		},
	},
	{
		name: "line",
		shape: { type: "line", color: "blue", width: 0.005, from: [0.05, 0.66], to: [0.95, 0.66] },
	},
	{ name: "rect", shape: { type: "rect", color: "green", width: 0.005, x: 0.66, y: 0.12, w: 0.26, h: 0.3 } },
	{
		name: "ellipse",
		shape: { type: "ellipse", color: "white", width: 0.005, x: 0.08, y: 0.1, w: 0.2, h: 0.3 },
	},
	{ name: "highlight", shape: { type: "highlight", color: "accent", x: 0, y: 0.82, w: 1, h: 0.18 } },
	{
		name: "text",
		shape: { type: "text", color: "white", at: [0.62, 0.5], text: "Lift the shadows", size: 0.035 },
	},
];

export const SAMPLE_ANNOTATION: Annotation = { v: 1, shapes: SAMPLE_SHAPES.map(({ shape }) => shape) };

export function SampleFrame({ children, className }: { children?: ReactNode; className?: string }) {
	return (
		<div
			className={cn(
				"relative aspect-video w-full overflow-hidden rounded-lg bg-linear-to-b from-info/60 to-chart-3/50",
				className,
			)}
		>
			<div aria-hidden className="absolute inset-x-0 bottom-0 h-1/3 bg-chart-4/40" />
			<div
				aria-hidden
				className="absolute top-[28%] left-[42%] aspect-square w-[14%] rounded-full bg-status-waiting/70"
			/>
			{children}
		</div>
	);
}

function AnnotationEditorDemo() {
	const [frameRef, size] = useElementSize<HTMLDivElement>();
	const [shapes, setShapes] = useState<AnnotationShape[]>(
		SAMPLE_SHAPES.slice(0, 2).map(({ shape }) => shape),
	);
	const [editing, setEditing] = useState(false);
	const annotation = toAnnotation(shapes);
	return (
		<div className="flex flex-col gap-3">
			<div ref={frameRef} className="relative">
				<SampleFrame>
					{!editing && annotation ? <AnnotationView annotations={[annotation]} /> : null}
				</SampleFrame>
				{editing && size.width > 0 ? (
					<AnnotationEditor
						rect={{ x: 0, y: 0, width: size.width, height: size.height }}
						initialShapes={shapes}
						label="Drawing on 00:00:12:10"
						hint="Draw on the frame. It attaches to your comment."
						onDone={(next) => {
							setShapes(next);
							setEditing(false);
						}}
					/>
				) : null}
			</div>
			<div className="flex items-center gap-toolbar">
				<Button size="sm" disabled={editing} onClick={() => setEditing(true)}>
					Draw on the frame
				</Button>
				<span className="text-mini text-muted-foreground">
					{shapes.length} {shapes.length === 1 ? "shape" : "shapes"} ·{" "}
					{toSvg(annotation ?? SAMPLE_ANNOTATION, 1920, 1080).length.toLocaleString()} bytes as SVG at 1080p
				</span>
			</div>
			{annotation ? (
				<pre className="max-h-48 overflow-auto rounded-md bg-inset p-3 font-mono text-micro text-muted-foreground">
					{JSON.stringify(annotation)}
				</pre>
			) : null}
		</div>
	);
}

function LetterboxDemo() {
	const [boxRef, size] = useElementSize<HTMLDivElement>();
	// A 2.39:1 scope picture in a 16:9 player: the drawing stays on the picture.
	const picture = containRect(size.width, size.height, 2.39, 1);
	return (
		<div ref={boxRef} className="relative aspect-video w-full overflow-hidden rounded-lg bg-black">
			{picture.width > 0 ? (
				<div
					className="absolute"
					style={{ left: picture.x, top: picture.y, width: picture.width, height: picture.height }}
				>
					<SampleFrame className="aspect-auto size-full rounded-none">
						<AnnotationView annotations={[SAMPLE_ANNOTATION]} />
					</SampleFrame>
				</div>
			) : null}
		</div>
	);
}
export function AnnotationSpecimen() {
	return (
		<Specimen
			title="Annotations"
			description="Drawings on a video frame: every shape, the toolbar, the editor and the read-only renderer."
		>
			<Row label="Every shape (read-only renderer)">
				<div className="grid w-full grid-cols-4 gap-3 max-md:grid-cols-2">
					{SAMPLE_SHAPES.map(({ name, shape }) => (
						<figure key={name} className="flex flex-col gap-1.5">
							<SampleFrame>
								<AnnotationView annotations={[{ v: 1, shapes: [shape] }]} label={`A ${name}`} />
							</SampleFrame>
							<figcaption className="font-mono text-micro text-muted-foreground">{name}</figcaption>
						</figure>
					))}
					<figure className="flex flex-col gap-1.5">
						<SampleFrame>
							<AnnotationView annotations={[SAMPLE_ANNOTATION]} />
						</SampleFrame>
						<figcaption className="font-mono text-micro text-muted-foreground">all</figcaption>
					</figure>
				</div>
			</Row>
			<Row label="Toolbar: pen, nothing drawn yet">
				<AnnotationToolbar
					className="dark w-full max-w-3xl rounded-lg bg-black"
					tool="pen"
					color="red"
					canUndo={false}
					canRedo={false}
					canDiscard={false}
					onToolChange={() => {}}
					onColorChange={() => {}}
					onUndo={() => {}}
					onRedo={() => {}}
					onDiscard={() => {}}
					onDone={() => {}}
				/>
			</Row>
			<Row label="Toolbar (the control bar row while drawing): select, undo and redo available">
				<AnnotationToolbar
					className="dark w-full max-w-3xl rounded-lg bg-black"
					tool="select"
					color="yellow"
					canUndo
					canRedo
					canDiscard
					onToolChange={() => {}}
					onColorChange={() => {}}
					onUndo={() => {}}
					onRedo={() => {}}
					onDiscard={() => {}}
					onDone={() => {}}
				/>
			</Row>
			<Row label="Editor: the ring and corner label mark the mode; Done, Esc or D leave it (V select, P pen, A arrow, L line, R box, O ellipse, H highlight, T text, 1–5 colour, ⌘Z, ⌫)">
				<div className="w-full">
					<AnnotationEditorDemo />
				</div>
			</Row>
			<Row label="Letterboxed: a 2.39:1 picture in a 16:9 player">
				<div className="w-full max-w-xl">
					<LetterboxDemo />
				</div>
			</Row>
		</Specimen>
	);
}
