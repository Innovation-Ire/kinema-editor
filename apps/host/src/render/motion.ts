import type { SequenceDocument } from "../../../../shared/editor/schema.ts";

type Layer = NonNullable<SequenceDocument["graphics"]>[number];
export function animatedGraphic(layer: Layer) {
	return layer.program !== undefined || layer.motion !== "still";
}

/** Local frame, exclusive duration: the same geometry is rasterized for preview and export. */
export function applyGraphicMotion(
	artwork: string,
	layer: Layer,
	width: number,
	height: number,
	frame: number,
	fps: number,
) {
	const duration = layer.endFrame - layer.startFrame;
	const local = frame - layer.startFrame;
	if (local < 0 || local >= duration) return "";
	const fade = Math.min(Math.round(fps * 0.25), Math.floor(duration / 3));
	const progress = duration > 1 ? local / (duration - 1) : 0;
	if (["fade", "rise", "slide"].includes(layer.motion) && fade > 0) {
		const opacity = Math.min(1, local / fade, (duration - local) / fade);
		const offset = Math.max(0, 1 - local / fade) ** 2;
		const x = layer.motion === "slide" ? -width * 0.05 * offset : 0;
		const y = layer.motion === "rise" ? height * 0.05 * offset : 0;
		return `<g opacity="${opacity}" transform="translate(${x} ${y})">${artwork}</g>`;
	}
	if (layer.motion === "drift" && duration > 1) {
		// FFmpeg perspective uses a one-based input-frame counter.
		const scale = 1 / (1 - (0.08 * (local + 1)) / (duration - 1));
		return `<g transform="translate(${width / 2} ${height / 2}) scale(${scale}) translate(${-width / 2} ${-height / 2})">${artwork}</g>`;
	}
	if (layer.motion === "orbit" && duration > 1)
		return `<g transform="rotate(${90 * progress} ${width / 2} ${height / 2})">${artwork}</g>`;
	if (layer.motion === "reveal" && duration > 1) {
		const wipe = Math.min(Math.ceil(fps * 0.8), Math.floor(duration / 2));
		if (local < wipe) {
			const edge = width * 1.005 * (1 - (1 - local / wipe) ** 2);
			return `<defs><linearGradient id="motion-wipe-gradient" gradientUnits="userSpaceOnUse" x1="${edge - 0.005 * width}" x2="${edge}" y1="0" y2="0"><stop offset="0" stop-color="white"/><stop offset="1" stop-color="black"/></linearGradient><mask id="motion-wipe" maskUnits="userSpaceOnUse" x="0" y="0" width="${width}" height="${height}"><rect width="${width}" height="${height}" fill="url(#motion-wipe-gradient)"/></mask></defs><g mask="url(#motion-wipe)">${artwork}</g>`;
		}
	}
	return artwork;
}
