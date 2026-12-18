import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { drawScene } from "./drawing.ts";

const gradient = [0, 0, 1920, 0, "#ff0000", "#0000ff"];
const vertices = [
	[0, 0, 0],
	[100, 0, 0],
	[0, 100, 0],
	[0, 0, 800],
	[100, 0, 800],
	[0, 100, 700],
];

describe("scripted scene drawings", () => {
	it("preserves exact Unicode copy, spacing and punctuation without admitting markup", () => {
		const content = '  “Café”  e\u0301 — العربية 中文 👩‍💻 <title> & "quotes"  ';
		const svg = drawScene([["text", content, 40, 80, 24, "#ffffff"]]);
		expect(svg).toContain('xml:space="preserve"');
		expect(svg).toContain('>  “Café”  e\u0301 — العربية 中文 👩‍💻 &lt;title&gt; &amp; "quotes"  </text>');
		expect(svg).not.toContain("<title>");
	});
	it("accepts bounded long copy and empty animation text without truncation", () => {
		const content = "A".repeat(512);
		expect(drawScene([["text", content, 0, 40, 24, "#ffffff"]])).toContain(`>${content}</text>`);
		expect(drawScene([["text", "", 0, 40, 24, "#ffffff"]])).toContain("></text>");
		expect(() => drawScene([["text", `${content}A`, 0, 40, 24, "#ffffff"]])).toThrow(/512/);
	});
	it("rejects invalid XML characters and line separators consistently", () => {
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
		])
			expect(() => drawScene([["text", `Before${invalid}after`, 0, 40, 24, "#ffffff"]])).toThrow(
				/Command 1: Use a single line/,
			);
	});
	it("renders gradients, curves, text and overlapping shapes to pixels", async () => {
		const sharp: typeof import("sharp").default = createRequire(import.meta.url)("sharp");
		const svg = drawScene([
			["rect", 0, 0, 1920, 1080, gradient],
			["circle", 960, 540, 100, "#00ff00"],
			[
				"path",
				"M 0,0 l10-20 1e1,2.5 H30 V30 Q40 40 50 50 t20 10 C1 2 3 4 5 6 s10 0 25 0 A30 20 0 0 1 200 200z",
				"none",
				gradient,
				3,
				0.3,
			],
			[
				"text",
				'Launch </text><image href="x"/> & Co.',
				960,
				320,
				64,
				"#ffffff",
				700,
				"middle",
				5,
				0.8,
				"mono",
			],
		]);
		expect(svg.match(/<linearGradient/g)).toHaveLength(1);
		expect(svg).toContain('stroke="url(#g0)"');
		expect(svg).toContain('font-family="monospace"');
		expect(svg).toContain('text-anchor="middle"');
		expect(svg).toContain("&lt;/text&gt;&lt;image");
		expect(svg).toContain("&amp; Co.");
		expect(svg).not.toContain("<image");
		const pixels = await sharp(
			Buffer.from(
				`<svg xmlns="http://www.w3.org/2000/svg" width="192" height="108" viewBox="0 0 1920 1080">${svg}</svg>`,
			),
		)
			.removeAlpha()
			.raw()
			.toBuffer();
		const middle = 54 * 192 * 3;
		expect(pixels[middle]).toBeGreaterThan(250);
		expect(pixels[middle + 96 * 3 + 1]).toBe(255);
		expect(pixels[middle + 191 * 3 + 2]).toBeGreaterThan(250);
	});
	it("projects from z=1600, lights individual faces and paints distant faces first", () => {
		const svg = drawScene([
			[
				"mesh",
				vertices,
				[
					[3, 4, 5],
					[0, 1, 2],
				],
				"#ffffff",
				0.7,
			],
		]);
		const polys = svg.match(/<polygon[^>]+>/g);
		expect(polys).toHaveLength(2);
		expect(polys?.[0]).toContain("960.000,540.000 1060.000,540.000 960.000,640.000");
		expect(polys?.[1]).toContain("960.000,540.000 1160.000,540.000 960.000,717.778");
		expect(polys?.[1]).toContain('opacity="0.7"');
		expect(new Set(svg.match(/fill="#[a-f0-9]{6}"/g)).size).toBe(2);
	});
	it("rejects malformed or out-of-range path data", () => {
		for (const d of [
			"L1 2",
			"M-1",
			"M0,,1",
			"M,1 2",
			"M1 2,",
			"M0 0R5 6",
			"M0 0Q1 2",
			"M1 2z0",
			"M0 0A1 1 0 2 1 3 4",
			"M0 0 A-1 0 0 1 1 1 1",
			"M1e999 0",
			"M16384 0l1 0",
			'M0 0" href="x',
		]) {
			expect(() => drawScene([["path", d, "none"]])).toThrow(/Command 1/);
		}
	});
	it("disallows injected markup, external references and malformed commands", () => {
		for (const command of [
			["image", "https://example.com"],
			["circle", 0, 0, 1, "url(file:///secret)"],
			["rect", 0, 0, 1, 1, [0, 0, 1, 1, "#ffaa00", '#000000" onload="x']],
			["text", "x", 0, 0, 40, "#ffffff", 400, 'start" onload="x'],
			["text", "x", 0, 0, 40, "#ffffff", null, null, null, null, "url(#font)"],
			["text", "x\0", 0, 0, 40, "#ffffff"],
			["rect", NaN, 0, 1, 1, "none"],
			["circle", 0, 0, -1, "none"],
			["circle", 0, 0, 1, "none", 1.01],
			["circle", 0, 0, 1, "none", 1, 2],
			["mesh", vertices, [[0, 1, 6]], "#ffffff"],
			["mesh", vertices, [[0, 1, 2.1]], "#ffffff"],
			["mesh", [[0, 0, 1600], ...vertices], [[0, 1, 2]], "#ffffff"],
		]) {
			expect(() => drawScene([["circle", 0, 0, 10, "none"], command])).toThrow(/Command 2/);
		}
	});
	it("bounds work across a frame", () => {
		expect(drawScene([])).toBe("");
		expect(() => drawScene(Array(1025).fill(["rect", 0, 0, 1, 1, "none"]))).toThrow(/1024/);
		expect(() => drawScene(Array(9).fill(["text", "T".repeat(512), 0, 0, 40, "#ffffff"]))).toThrow(/4096/);
		expect(() =>
			drawScene(Array(2).fill(["mesh", vertices, Array(1025).fill([0, 1, 2]), "#ffffff"])),
		).toThrow(/2048/);
	});
});
