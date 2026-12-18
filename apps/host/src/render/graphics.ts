import { createRequire } from "node:module";
import { join } from "node:path";
import { GraphicsSchema, type SequenceDocument as Timeline } from "../../../../shared/editor/schema.ts";
import type { SequenceDocument } from "./compiler.ts";

type Layer = NonNullable<Timeline["graphics"]>[number];
function graphicSvg(layer: Layer, width: number, height: number) {
	const artwork = layer.elements
		.map((element) => {
			const x = element.x * width,
				y = element.y * height;
			const opacity = element.opacity ?? 1;
			switch (element.kind) {
				case "rect":
					return `<rect x="${x}" y="${y}" width="${element.width * width}" height="${element.height * height}" fill="${element.color}" opacity="${opacity}"/>`;
				case "line":
					return `<line x1="${x}" y1="${y}" x2="${element.x2 * width}" y2="${element.y2 * height}" stroke="${element.color}" stroke-width="${element.stroke * height}" opacity="${opacity}"/>`;
				case "ellipse": {
					const rx = (element.width * width) / 2,
						ry = (element.height * height) / 2;
					return `<ellipse cx="${x + rx}" cy="${y + ry}" rx="${rx}" ry="${ry}" fill="${element.stroke ? "none" : element.color}" stroke="${element.color}" stroke-width="${(element.stroke ?? 0) * height}" opacity="${opacity}"/>`;
				}
				case "text": {
					const text = element.text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
					const font = { sans: "sans-serif", mono: "monospace", serif: "serif" }[element.font];
					const anchor = { center: "middle", left: "start", right: "end" }[element.align];
					return `<text x="${x}" y="${y}" font-family="${font}" font-size="${element.size * height}" font-weight="${element.bold ? 700 : 400}" letter-spacing="${(element.tracking ?? 0) * element.size * height}" text-anchor="${anchor}" fill="${element.color}" opacity="${opacity}">${text}</text>`;
				}
				default:
					throw new Error("Unsupported graphic element");
			}
		})
		.join("");
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${artwork}</svg>`;
	return Buffer.from(svg);
}

export async function previewGraphics(
	image: Buffer,
	document: SequenceDocument,
	frame: number,
	graphics: unknown,
) {
	const sharp: typeof import("sharp").default = createRequire(import.meta.url)("sharp");
	const ratio = Math.min(960 / document.width, 540 / document.height);
	const width = Math.max(1, Math.round(document.width * ratio)),
		height = Math.max(1, Math.round(document.height * ratio));
	const layers = GraphicsSchema.parse(graphics).filter((g) => g.startFrame <= frame && frame < g.endFrame);
	return sharp(image)
		.resize(width, height, { fit: "contain" })
		.composite(layers.map((g) => ({ input: graphicSvg(g, width, height) })))
		.jpeg()
		.toBuffer();
}
export async function renderGraphics(document: SequenceDocument, directory: string, signal?: AbortSignal) {
	const { width, height } = document;
	const sharp: typeof import("sharp").default = createRequire(import.meta.url)("sharp");
	for (const [index, layer] of GraphicsSchema.parse(document.graphics).entries()) {
		signal?.throwIfAborted();
		await sharp(graphicSvg(layer, width, height))
			.ensureAlpha()
			.png()
			.toFile(join(directory, `graphic-${index}.png`));
	}
}
