import type { CSSProperties } from "react";
import "./pixel-status-glyph.css";

/* A thread's state as a pixel glyph, 12px unless sized, from the Neo UI Lab's
   loading-states experiment: a 4x4 octagon of rounded cells in the state's
   hue, lit cells over a faint field. Working runs a lit head round the ring
   (CSS, so it costs no renders); needs-you is the same ring, lit and still,
   with its bottom-right corner filled in, a speech bubble's tail; done is a
   check; failed is an X whose arms reach the octagon's corners. */
export type PixelStatus = "working" | "attention" | "done" | "failed" | "idle";

const ROWS: Record<PixelStatus, readonly string[]> = {
	working: [" oo ", "o..o", "o..o", " oo "],
	attention: [" ## ", "#..#", "#..#", " ###"],
	done: [" ..#", "#.#.", ".#..", " .. "],
	failed: ["#..#", ".##.", ".##.", "#..#"],
	idle: [" .. ", "....", "....", " .. "],
};

/* The ring's cells clockwise from the top: the head lights them in turn. */
const RING_ORDER: Record<number, number> = {
	1: 0,
	2: 1,
	7: 2,
	11: 3,
	14: 4,
	13: 5,
	8: 6,
	4: 7,
};

const CELL = 3;
const PITCH = 4;
/* One glyph in viewBox units, and the turn's frames: the head moves one
   ring cell a frame. */
const FRAME = 15;
const FRAMES = 8;
/* The field's opacity (pixel-status-glyph.css), and the step a ring cell
   fades towards it each frame after the head leaves it. */
const FIELD = 0.12;
const FADE = (1 - FIELD) / FRAMES;

/* Frame numbers, mapped over as values (they key the strip's cells). */
const FRAME_LIST = Array.from({ length: FRAMES }, (_, frame) => frame);

const cellsOf = (status: PixelStatus) => Array.from(ROWS[status].join(""), (char, slot) => ({ char, slot }));

function Cell({
	slot,
	offset = 0,
	lit,
	ring,
	opacity,
}: {
	slot: number;
	offset?: number;
	lit?: boolean;
	ring?: number;
	opacity?: number;
}) {
	return (
		<rect
			x={offset + (slot % 4) * PITCH}
			y={Math.floor(slot / 4) * PITCH}
			width={CELL}
			height={CELL}
			rx={CELL * 0.375}
			data-lit={lit || undefined}
			data-ring={ring}
			/* A working ring cell's opacity in its frame (pixel-status-glyph.css
			   reads it, so reduced motion can light the whole ring). */
			style={opacity === undefined ? undefined : ({ "--pixel-cell": opacity } as CSSProperties)}
		/>
	);
}

/* Working: the turn's eight frames drawn side by side in one strip that the
   12px glyph box steps across, so a glyph runs one compositor-only
   transform. (Each ring cell used to run its own opacity animation, and SVG
   cells can't be composited: style, paint and raster every frame, for as
   long as the thread worked.) In frame f the ring cell r is (f - r) steps
   into its fade, so the head sits on cell f with the trail fading behind,
   as before. */
function WorkingGlyph({ className, size }: { className?: string; size: number }) {
	const cells = cellsOf("working");
	return (
		<span
			aria-hidden="true"
			data-pixel-status="working"
			className={className}
			style={{ "--pixel-size": `${size}px` } as CSSProperties}
		>
			{/* The strip moves as an HTML box: a transform on it composites in
			   every engine, where one on the svg itself may not. */}
			<span data-pixel-strip>
				<svg
					aria-hidden="true"
					viewBox={`0 0 ${FRAME * FRAMES} ${FRAME}`}
					width={size * FRAMES}
					height={size}
					style={{ width: size * FRAMES, height: size }}
				>
					{FRAME_LIST.map((frame) =>
						cells.map(({ char, slot }) => {
							if (char === " ") return null;
							const ring = RING_ORDER[slot];
							return (
								<Cell
									key={`${frame}:${slot}`}
									slot={slot}
									offset={frame * FRAME}
									ring={ring}
									opacity={ring === undefined ? undefined : 1 - FADE * ((frame - ring + FRAMES) % FRAMES)}
								/>
							);
						}),
					)}
				</svg>
			</span>
		</span>
	);
}

export function PixelStatusGlyph({
	status,
	className,
	size = 12,
}: {
	status: PixelStatus;
	className?: string;
	/* Its box in px; the cells scale with it. The svgs carry it inline: a
	   host that sizes unclassed svgs (a tab's [&_svg]:size-3.5) would
	   otherwise stretch the glyph, and squash the working strip. */
	size?: number;
}) {
	if (status === "working") return <WorkingGlyph className={className} size={size} />;
	return (
		<svg
			aria-hidden="true"
			viewBox={`0 0 ${FRAME} ${FRAME}`}
			width={size}
			height={size}
			style={{ width: size, height: size }}
			data-pixel-status={status}
			className={className}
		>
			{cellsOf(status).map(({ char, slot }) =>
				char === " " ? null : <Cell key={slot} slot={slot} lit={char === "#"} />,
			)}
		</svg>
	);
}
