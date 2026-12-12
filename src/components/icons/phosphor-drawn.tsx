/* Phosphor-style glyphs drawn for Kinema where Phosphor has no good twin
 * for one of icons.tsx's exports. Each is an original drawing on Phosphor's
 * grid: a 256 viewBox, the regular weight a 16-unit round stroke, bold 24,
 * and fill a solid body with the details knocked out or kept as regular
 * strokes. They take the props icons.tsx hands a Phosphor icon. MIT like
 * the rest of the repo. */

import { type ReactNode, type SVGProps, useId } from "react";

export type GlyphWeight = "regular" | "bold" | "fill";

/** What icons.tsx passes a glyph: the caller's svg props with the size and
 * the weight already resolved. */
export type GlyphProps = Omit<SVGProps<SVGSVGElement>, "children"> & {
	size: number | string;
	weight: GlyphWeight;
	mirrored?: boolean;
};

/* The stroke a regular or bold glyph draws with. */
function line(weight: GlyphWeight) {
	return {
		fill: "none",
		stroke: "currentColor",
		strokeWidth: weight === "bold" ? 24 : 16,
		strokeLinecap: "round",
		strokeLinejoin: "round",
	} as const;
}

/* `draw` returns the glyph's children for a weight (and gets a document-unique
   id for a mask); the root matches what @phosphor-icons/react renders. */
function glyph(draw: (weight: GlyphWeight, id: string) => ReactNode) {
	return function PhosphorGlyph({ size, weight, mirrored, ...props }: GlyphProps) {
		const id = useId();
		return (
			<svg
				xmlns="http://www.w3.org/2000/svg"
				viewBox="0 0 256 256"
				width={size}
				height={size}
				fill="currentColor"
				transform={mirrored ? "scale(-1, 1)" : undefined}
				aria-hidden="true"
				{...props}
			>
				{draw(weight, id)}
			</svg>
		);
	};
}

/* The fill weight's paint: a solid body, holes cut with the even-odd rule. */
const solid = { fill: "currentColor", fillRule: "evenodd" } as const;

/* The annotate tool's straight line: one diagonal stroke, bold for fill as
   Phosphor's bare-stroke glyphs are. */
export const LineGlyph = /* @__PURE__ */ glyph((weight) => (
	<path d="M56,200,200,56" {...line(weight === "fill" ? "bold" : weight)} />
));

export const BrainSparkleGlyph = /* @__PURE__ */ glyph((weight, id) => {
	const outline =
		"M112,80A27.6,27.6,0,0,0,66,78A30.2,30.2,0,0,0,36,124A31.3,31.3,0,0,0,40,176A32.4,32.4,0,0,0,78,216A21,21,0,0,0,112,208A21,21,0,0,0,146,216A32.4,32.4,0,0,0,184,176A31.3,31.3,0,0,0,188,124A30.2,30.2,0,0,0,158,78A27.6,27.6,0,0,0,112,80Z";
	const folds =
		"M36,124c20,0,36,12,40,32M188,124c-20,0,-36,12,-40,32M66,78c0,16,6,28,18,34M158,78c0,16,-6,28,-18,34";
	const sparkle = <path d="M206,24Q212,44,232,50Q212,56,206,76Q200,56,180,50Q200,44,206,24Z" />;
	if (weight === "fill") {
		/* The fill knocks the folds and the midline out of a solid brain. */
		const mask = `${id}brain`;
		return (
			<>
				<mask id={mask}>
					<path d={outline} fill="white" stroke="white" strokeWidth={16} strokeLinejoin="round" />
					<path d={`M112,64V224${folds}`} {...line("regular")} stroke="black" />
				</mask>
				<rect width="256" height="256" mask={`url(#${mask})`} />
				{sparkle}
			</>
		);
	}
	return (
		<>
			<path d={`${outline}M112,80V208${folds}`} {...line(weight)} />
			{sparkle}
		</>
	);
});

export const ClonePlusGlyph = /* @__PURE__ */ glyph((weight) =>
	weight === "fill" ? (
		<>
			<path
				{...solid}
				d="M40,80H168a8,8,0,0,1,8,8V216a8,8,0,0,1-8,8H40a8,8,0,0,1-8-8V88A8,8,0,0,1,40,80ZM96,120v24H72a8,8,0,0,0,0,16H96v24a8,8,0,0,0,16,0V160h24a8,8,0,0,0,0-16H112V120a8,8,0,0,0-16,0Z"
			/>
			<path d="M88,80V40H216V168H176" {...line("regular")} />
		</>
	) : (
		<g {...line(weight)}>
			<rect x="40" y="88" width="128" height="128" />
			<path d="M88,88V40H216V168H168M104,120v64M72,152h64" />
		</g>
	),
);

export const FilePenGlyph = /* @__PURE__ */ glyph((weight) =>
	weight === "fill" ? (
		<>
			<path
				{...solid}
				d="M113.6,232H56a16,16,0,0,1-16-16V40A16,16,0,0,1,56,24h88a8,8,0,0,1,5.66,2.34l48,48A8,8,0,0,1,200,80V92.6L118.8,173.8L108.7,214.1ZM144,80V44l36,36Z"
			/>
			<path
				transform="translate(132,220) rotate(45)"
				d="M0,0L-18,-30V-108H18V-30Z"
				stroke="currentColor"
				strokeWidth={16}
				strokeLinejoin="round"
			/>
		</>
	) : (
		<g {...line(weight)}>
			<path d="M100,224H56a8,8,0,0,1-8-8V40a8,8,0,0,1,8-8h88l48,48v12M144,32V80h48" />
			<g transform="translate(132,220) rotate(45)">
				<path d="M0,0L-18,-30V-108H18V-30ZM-18,-30H18" />
			</g>
		</g>
	),
);

export const GitPullRequestClosedGlyph = /* @__PURE__ */ glyph((weight) =>
	weight === "fill" ? (
		<>
			<circle cx="72" cy="64" r="32" />
			<circle cx="200" cy="192" r="32" />
			<g {...line("regular")}>
				<circle cx="72" cy="192" r="24" />
				<path d="M72,96V168M200,160V120M176,40l48,48M224,40l-48,48" />
			</g>
		</>
	) : (
		<g {...line(weight)}>
			<circle cx="72" cy="64" r="24" />
			<circle cx="72" cy="192" r="24" />
			<circle cx="200" cy="192" r="24" />
			<path d="M72,88V168M200,168V120M176,40l48,48M224,40l-48,48" />
		</g>
	),
);

export const LaptopBaseGlyph = /* @__PURE__ */ glyph((weight) => {
	/* A closed screen over a separate rounded base; Phosphor's laptop has
	   an open screen on a slab, which stays LaptopIcon's twin. */
	const body = weight === "fill" ? "currentColor" : "none";
	return (
		<g {...line(weight === "fill" ? "regular" : weight)}>
			<rect x="40" y="48" width="176" height="120" rx="16" fill={body} />
			<path d="M24,192H232a24,24,0,0,1-24,24H48A24,24,0,0,1,24,192Z" fill={body} />
		</g>
	);
});

export const LayoutBottomGlyph = /* @__PURE__ */ glyph((weight) =>
	weight === "fill" ? (
		<path
			{...solid}
			d="M40,40H216a16,16,0,0,1,16,16V200a16,16,0,0,1-16,16H40a16,16,0,0,1-16-16V56A16,16,0,0,1,40,40ZM40,56V152H216V56Z"
		/>
	) : (
		<g {...line(weight)}>
			<rect x="32" y="48" width="192" height="160" rx="8" />
			<path d="M32,160H224" />
		</g>
	),
);

export const LayoutMoveToRightGlyph = /* @__PURE__ */ glyph((weight) =>
	weight === "fill" ? (
		<>
			<path
				{...solid}
				d="M40,40H216a16,16,0,0,1,16,16V200a16,16,0,0,1-16,16H40a16,16,0,0,1-16-16V56A16,16,0,0,1,40,40ZM40,56V200H152V56Z"
			/>
			<path d="M64,128h56M96,104l24,24-24,24" {...line("regular")} />
		</>
	) : (
		<g {...line(weight)}>
			<rect x="32" y="48" width="192" height="160" rx="8" />
			<path d="M160,48V208M64,128h56M96,104l24,24-24,24" />
		</g>
	),
);

export const PhoneMessageGlyph = /* @__PURE__ */ glyph((weight) => (
	<g {...line(weight === "fill" ? "regular" : weight)} fill={weight === "fill" ? "currentColor" : "none"}>
		<path
			transform="translate(96,160) rotate(45)"
			d="M-104,-28a8,8,0,0,1,8-8H-60a8,8,0,0,1,8,8V0Q0,24,52,0V-28a8,8,0,0,1,8-8H96a8,8,0,0,1,8,8V8Q0,88,-104,8Z"
		/>
		<path d="M150,100A40,40,0,1,1,168,112L144,120Z" />
	</g>
));

export const RoboticArmGlyph = /* @__PURE__ */ glyph((weight) => {
	const body = weight === "fill" ? "currentColor" : "none";
	return (
		<g {...line(weight === "fill" ? "regular" : weight)}>
			<path d="M32,216H160M60,216V196a12,12,0,0,1,12-12h48a12,12,0,0,1,12,12v20" fill={body} />
			<circle cx="96" cy="144" r="20" fill={body} />
			<circle cx="60" cy="72" r="20" fill={body} />
			{/* The fill's links draw bold, so the arm holds its own beside solid glyphs. */}
			<path
				d="M96,184V164M86,126L70,92M80,68L184,52V84M184,84L156,112v24M184,84l28,28v24"
				strokeWidth={weight === "fill" ? 24 : undefined}
			/>
		</g>
	);
});

export const StopwatchBoltGlyph = /* @__PURE__ */ glyph((weight) =>
	weight === "fill" ? (
		<>
			<path {...solid} d="M128,40a96,96,0,1,1,0,192a96,96,0,1,1,0-192ZM140,80L96,148h32l-12,48l44-68H128Z" />
			<path d="M104,16h48M200,60l16-16" {...line("regular")} />
		</>
	) : (
		<g {...line(weight)}>
			<circle cx="128" cy="136" r="88" />
			<path d="M104,16h48M200,60l16-16M140,80L96,148h32l-12,48l44-68H128Z" />
		</g>
	),
);
