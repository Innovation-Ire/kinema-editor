import { copyFile, link, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { GraphicsSchema, type SequenceDocument as Timeline } from "../../../../shared/editor/schema.ts";
import { rateValue, type SequenceDocument } from "./compiler.ts";
import { animatedGraphic, applyGraphicMotion } from "./motion.ts";
import { sceneSvg } from "./scene.ts";

type Layer = NonNullable<Timeline["graphics"]>[number];
export async function graphicSvg(layer: Layer, width: number, height: number, frame: number, fps: number) {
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
					return `<text x="${x}" y="${y}" xml:space="preserve" font-family="${font}" font-size="${element.size * height}" font-weight="${element.bold ? 700 : 400}" letter-spacing="${(element.tracking ?? 0) * element.size * height}" text-anchor="${anchor}" fill="${element.color}" opacity="${opacity}">${text}</text>`;
				}
				default:
					throw new Error("Unsupported graphic element");
			}
		})
		.join("");
	const scene = layer.program
		? `<g transform="scale(${width / 1920} ${height / 1080})">${await sceneSvg(layer.program, frame - layer.startFrame, layer.endFrame - layer.startFrame, fps)}</g>`
		: "";
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${applyGraphicMotion(artwork + scene, layer, width, height, frame, fps)}</svg>`;
	return Buffer.from(svg);
}

export async function previewGraphics(
	image: Buffer | undefined,
	document: SequenceDocument,
	frame: number,
	graphics: unknown,
) {
	const sharp: typeof import("sharp").default = createRequire(import.meta.url)("sharp");
	const ratio = Math.min(960 / document.width, 540 / document.height);
	const width = Math.max(1, Math.round(document.width * ratio)),
		height = Math.max(1, Math.round(document.height * ratio));
	const layers = GraphicsSchema.parse(graphics).filter((g) => g.startFrame <= frame && frame < g.endFrame);
	const overlays = [];
	for (const layer of layers)
		overlays.push({ input: await graphicSvg(layer, width, height, frame, rateValue(document.frameRate)) });
	const background = image
		? sharp(image).resize(width, height, { fit: "contain" })
		: sharp({ create: { width, height, channels: 3, background: "#000000" } });
	return background.composite(overlays).jpeg().toBuffer();
}
export async function renderGraphics(
	document: SequenceDocument,
	directory: string,
	signal?: AbortSignal,
	onStage?: (stage: string, tool: string) => Promise<void>,
) {
	const { width, height } = document;
	const fps = rateValue(document.frameRate);
	const target = join(directory, "graphics");
	await mkdir(target, { mode: 0o700 });
	const sharp: typeof import("sharp").default = createRequire(import.meta.url)("sharp");
	const layers = GraphicsSchema.parse(document.graphics);
	const total = layers.reduce((sum, g) => sum + (animatedGraphic(g) ? g.endFrame - g.startFrame : 0), 0);
	const parallelism = width * height <= 1920 * 1080 ? Math.min(3, availableParallelism()) : 1;
	let completed = 0,
		reported = 0;
	for (const [index, layer] of layers.entries()) {
		let previous: { svg: Buffer; path: string } | undefined;
		const frames = animatedGraphic(layer) ? layer.endFrame - layer.startFrame : 1;
		for (let offset = 0; offset < frames; offset += parallelism) {
			signal?.throwIfAborted();
			if (animatedGraphic(layer) && (completed === 0 || Date.now() - reported >= 5000)) {
				await onStage?.(`Animating frame ${completed + 1} of ${total}`, "graphics.render");
				reported = Date.now();
			}
			const batch = Array.from({ length: Math.min(parallelism, frames - offset) }, (_, i) => offset + i);
			const rendered = await Promise.allSettled(
				batch.map(async (frame) => {
					signal?.throwIfAborted();
					const svg = await graphicSvg(layer, width, height, layer.startFrame + frame, fps);
					signal?.throwIfAborted();
					const path = join(target, `${index}-${frame}.png`);
					if (previous && svg.equals(previous.svg)) {
						const source = previous.path;
						await link(source, path).catch(() => copyFile(source, path));
					} else {
						await sharp(svg).ensureAlpha().png().toFile(path);
					}
					return { svg, path };
				}),
			);
			for (const result of rendered) {
				if (result.status === "rejected") throw result.reason;
				previous = result.value;
			}
			if (animatedGraphic(layer)) completed += batch.length;
		}
	}
	signal?.throwIfAborted();
}
