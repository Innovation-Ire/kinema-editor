import { describe, expect, it } from "vitest";
import { GraphicsSchema, GraphicTextSchema } from "./schema.ts";

function layer(text: string) {
	return {
		startFrame: 0,
		endFrame: 24,
		motion: "still",
		elements: [
			{
				kind: "text",
				text,
				x: 0.5,
				y: 0.5,
				color: "#ffffff",
				font: "sans",
				bold: false,
				align: "center",
				size: 0.05,
			},
		],
	};
}

describe("graphic text validation", () => {
	it("preserves exact copy including surrounding spaces, Unicode and punctuation", () => {
		const copy = '  “Café”  e\u0301 — العربية 中文 👩‍💻 <title> & "quotes"  ';
		const input = [layer(copy)];
		expect(GraphicsSchema.parse(input)).toEqual(input);
		expect(GraphicTextSchema.parse(copy)).toBe(copy);
	});
	it("accepts up to 512 code units without truncating long static titles", () => {
		const input = [layer("A".repeat(512))];
		expect(GraphicsSchema.parse(input)).toEqual(input);
		expect(GraphicsSchema.safeParse([layer("A".repeat(513))]).success).toBe(false);
	});
	it("rejects invalid XML characters and multiline text in both contracts", () => {
		for (const invalid of [
			"\0",
			"\t",
			"\n",
			"\r",
			"\u007f",
			"\ud800",
			"\udfff",
			"\ufffe",
			"\uffff",
			"\u2028",
			"\u2029",
		]) {
			const copy = `Before${invalid}after`;
			expect(GraphicTextSchema.safeParse(copy).success).toBe(false);
			expect(GraphicsSchema.safeParse([layer(copy)]).success).toBe(false);
		}
	});
	it("retains static nonblank validation while permitting empty animated text", () => {
		for (const copy of ["", "   ", "\u00a0"])
			expect(GraphicsSchema.safeParse([layer(copy)]).success).toBe(false);
		expect(GraphicTextSchema.parse("")).toBe("");
	});
});

describe("graphic preview invariants", () => {
	it("rejects empty or reversed intervals before rendering static or procedural layers", () => {
		for (const base of [layer("Title"), { ...layer("Title"), elements: [], program: "return []" }]) {
			for (const endFrame of [12, 11]) {
				const result = GraphicsSchema.safeParse([{ ...base, startFrame: 12, endFrame }]);
				expect(result.success).toBe(false);
				if (!result.success) expect(result.error.issues[0]?.path).toEqual([0, "endFrame"]);
			}
			expect(GraphicsSchema.safeParse([{ ...base, startFrame: 12, endFrame: 13 }]).success).toBe(true);
		}
	});
	it("rejects rectangle and ellipse overflow with the offending element path", () => {
		for (const kind of ["rect", "ellipse"]) {
			for (const [position, extent] of [
				["x", "width"],
				["y", "height"],
			] as const) {
				const shape = { kind, x: 0, y: 0, width: 0.5, height: 0.5, color: "#ffffff", [position]: 0.6 };
				const result = GraphicsSchema.safeParse([{ ...layer("Title"), elements: [shape] }]);
				expect(result.success).toBe(false);
				if (!result.success) expect(result.error.issues[0]?.path).toEqual([0, "elements", 0, extent]);
			}
		}
	});
	it("preserves boundary-touching shapes and the core validator's floating-point tolerance", () => {
		for (const kind of ["rect", "ellipse"]) {
			for (const x of [0.5, 0.5000005]) {
				const input = [
					{
						...layer("Title"),
						elements: [{ kind, x, y: 0.5, width: 0.5, height: 0.5, color: "#ffffff" }],
					},
				];
				expect(GraphicsSchema.parse(input)).toEqual(input);
			}
		}
	});
});
