import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import sharp from "sharp";
import { GraphicsSchema } from "../../../../shared/editor/schema.ts";
import { fixture } from "../../../../shared/editor/test-fixtures.ts";
import { graphicSvg, previewGraphics, renderGraphics } from "./graphics.ts";

const element = {
	kind: "text",
	text: "  Héllo  & <世界> “OK”  ",
	x: 0.5,
	y: 0.5,
	size: 0.05,
	color: "#ffffff",
	font: "sans",
	bold: false,
	align: "center",
};

test("graphic text escapes XML without changing Unicode, punctuation or whitespace", async () => {
	const [layer] = GraphicsSchema.parse([
		{ startFrame: 7, endFrame: 14, motion: "still", elements: [element] },
	]);
	assert.ok(layer);
	const svg = (await graphicSvg(layer, 320, 180, 7, 24)).toString();
	assert.ok(svg.includes('xml:space="preserve"'));
	assert.ok(svg.includes("  Héllo  &amp; &lt;世界&gt; “OK”  "));
});

test("all motions render short rational-rate sequences identically to preview including exclusive end", async () => {
	for (const duration of [1, 2, 9]) {
		for (const motion of ["still", "fade", "rise", "slide", "drift", "reveal", "orbit"] as const) {
			const root = await mkdtemp(join(tmpdir(), "kinema-motion-"));
			try {
				const document = {
					...fixture(),
					width: 960,
					height: 540,
					frameRate: { numerator: 30000, denominator: 1001 },
					graphics: GraphicsSchema.parse([
						{ startFrame: 7, endFrame: 7 + duration, motion, elements: [element] },
					]),
				};
				await renderGraphics(document, root);
				assert.equal((await readdir(join(root, "graphics"))).length, motion === "still" ? 1 : duration);
				for (const offset of new Set([0, Math.floor(duration / 2), duration - 1])) {
					const exported = await readFile(join(root, "graphics", `0-${motion === "still" ? 0 : offset}.png`));
					const background = sharp({
						create: { width: 960, height: 540, channels: 3, background: "#000000" },
					});
					const composite = await background
						.composite([{ input: await sharp(exported).resize(960, 540).toBuffer() }])
						.jpeg()
						.toBuffer();
					const actual = await sharp(
						await previewGraphics(undefined, document, 7 + offset, document.graphics),
					)
						.raw()
						.toBuffer();
					const expected = await sharp(composite).raw().toBuffer();
					const error =
						actual.reduce((sum, p, i) => sum + Math.abs(p - (expected[i] ?? 0)), 0) / actual.length;
					assert.ok(error < 2, `${motion}/${duration}/${offset}: ${error}`);
				}
				for (const frame of [6, 7 + duration]) {
					const pixels = await sharp(await previewGraphics(undefined, document, frame, document.graphics))
						.raw()
						.toBuffer();
					assert.ok(pixels.every((p) => p === 0));
				}
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		}
	}
});
