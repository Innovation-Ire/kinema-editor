import { GraphicTextSchema } from "../../../../shared/editor/schema.ts";

function tuple(value: unknown, min: number, max: number, label: string): unknown[] {
	if (!Array.isArray(value) || value.length < min || value.length > max)
		throw new Error(`${label} needs ${min === max ? min : `${min}–${max}`} entries`);
	return value;
}

function number(value: unknown, min = -16384, max = 16384) {
	if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max)
		throw new Error(`Expected a number from ${min} to ${max}`);
	return value;
}

function color(value: unknown, light: number) {
	if (typeof value !== "string" || !/^#[0-9a-f]{6}$/i.test(value)) throw new Error("Use #rrggbb for colors");
	if (light === 1) return value;
	return value.replace(/[0-9a-f]{2}/gi, (s) =>
		Math.round(Number.parseInt(s, 16) * light)
			.toString(16)
			.padStart(2, "0"),
	);
}

const arity = new Map(Object.entries({ M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7, Z: 0 }));

function pathData(path: string) {
	if (!/^[ \r\n\t]*[Mm]/.test(path)) throw new Error("Path must start with M or m");
	let x = 0,
		y = 0,
		startX = 0,
		startY = 0;
	const numeric = /[ \r\n\t]*(,[ \r\n\t]*)?([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/y;
	for (const segment of path.trim().split(/(?=[MmLlHhVvCcSsQqTtAaZz])/)) {
		const command = segment.charAt(0).toUpperCase();
		const count = arity.get(command);
		if (count === undefined) throw new Error("Invalid path command");
		if (command === "Z") {
			if (!/^[Zz][ \r\n\t]*$/.test(segment)) throw new Error("Z takes no arguments");
			x = startX;
			y = startY;
			continue;
		}
		const relative = segment.charAt(0) !== command;
		let first = true;
		numeric.lastIndex = 1;
		while (true) {
			for (let i = 0; i < count; i++) {
				const match = numeric.exec(segment);
				if (!match?.[2] || (first && i === 0 && match[1]))
					throw new Error(`Path ${command} expects groups of ${count} numbers`);
				const n = number(Number(match[2]));
				if (command === "A") {
					if (i < 2 && n < 0) throw new Error("Arc radii cannot be negative");
					if ((i === 3 || i === 4) && !/^[01]$/.test(match[2])) throw new Error("Arc flags must be 0 or 1");
				}
				if (command === "H" || i === count - 2) x = number(n + (relative ? x : 0));
				else if (i === count - 1) y = number(n + (relative ? y : 0));
			}
			if (command === "M" && first) {
				startX = x;
				startY = y;
			}
			first = false;
			if (/^[ \r\n\t]*$/.test(segment.slice(numeric.lastIndex))) break;
		}
	}
	return path;
}

export function drawScene(value: unknown): string {
	const definitions = new Map<string, string>();
	function paint(fill: unknown, light = 1) {
		if (fill === "none") return fill;
		if (!Array.isArray(fill)) return color(fill, light);
		const [x1, y1, x2, y2, a, b] = tuple(fill, 6, 6, "Linear gradient");
		const gradient = `gradientUnits="userSpaceOnUse" x1="${number(x1)}" y1="${number(y1)}" x2="${number(x2)}" y2="${number(y2)}"><stop offset="0" stop-color="${color(a, light)}"/><stop offset="1" stop-color="${color(b, light)}"/></linearGradient>`;
		const id = definitions.get(gradient) ?? `g${definitions.size}`;
		definitions.set(gradient, id);
		return `url(#${id})`;
	}
	let paths = 0,
		text = 0,
		faces = 0,
		vertices = 0,
		indices = 0;
	const svg: string[] = [];
	for (const entry of tuple(value, 0, 1024, "Scene")) {
		try {
			const args = tuple(entry, 1, 11, "Drawing command");
			switch (args[0]) {
				case "rect": {
					const [, x, y, w, h, fill, opacity] = tuple(args, 6, 7, "rect");
					svg.push(
						`<rect x="${number(x)}" y="${number(y)}" width="${number(w, 0)}" height="${number(h, 0)}" fill="${paint(fill)}" opacity="${number(opacity ?? 1, 0, 1)}"/>`,
					);
					break;
				}
				case "circle": {
					const [, x, y, r, fill, opacity] = tuple(args, 5, 6, "circle");
					svg.push(
						`<circle cx="${number(x)}" cy="${number(y)}" r="${number(r, 0)}" fill="${paint(fill)}" opacity="${number(opacity ?? 1, 0, 1)}"/>`,
					);
					break;
				}
				case "path": {
					const [, d, fill, stroke, width, opacity] = tuple(args, 3, 6, "path");
					if (typeof d !== "string" || d.length > 8192 || !/^[A-Za-z0-9.,+\- \r\n\t]+$/.test(d))
						throw new Error("Use SVG path data up to 8192 characters");
					paths += d.length;
					if (paths > 65536) throw new Error("Scene exceeds 65536 path characters");
					svg.push(
						`<path d="${pathData(d)}" fill="${paint(fill)}" stroke="${paint(stroke ?? "none")}" stroke-width="${number(width ?? 1, 0, 512)}" opacity="${number(opacity ?? 1, 0, 1)}"/>`,
					);
					break;
				}
				case "text": {
					const [, content, x, y, size, fill, weight, anchor, spacing, opacity, font] = tuple(
						args,
						6,
						11,
						"text",
					);
					const parsed = GraphicTextSchema.safeParse(content);
					if (!parsed.success) throw new Error("Use a single line of up to 512 characters");
					text += parsed.data.length;
					if (text > 4096) throw new Error("Scene exceeds 4096 text characters");
					const align = anchor ?? "start";
					if (align !== "start" && align !== "middle" && align !== "end")
						throw new Error("Use start, middle or end for anchor");
					const family =
						font == null || font === "sans" ? "sans-serif" : font === "mono" ? "monospace" : font;
					if (family !== "sans-serif" && family !== "monospace" && family !== "serif")
						throw new Error("Use sans, mono or serif for font");
					const escaped = parsed.data
						.replaceAll("&", "&amp;")
						.replaceAll("<", "&lt;")
						.replaceAll(">", "&gt;");
					svg.push(
						`<text xml:space="preserve" x="${number(x)}" y="${number(y)}" font-family="${family}" font-size="${number(size, 1, 1024)}" font-weight="${number(weight ?? 400, 100, 900)}" text-anchor="${align}" letter-spacing="${number(spacing ?? 0, -512, 512)}" fill="${paint(fill)}" opacity="${number(opacity ?? 1, 0, 1)}">${escaped}</text>`,
					);
					break;
				}
				case "mesh": {
					const [, coords, polygons, fill, opacity] = tuple(args, 4, 5, "mesh");
					const points = tuple(coords, 3, 4096, "Mesh vertices");
					const surfaces = tuple(polygons, 1, 2048, "Mesh faces");
					vertices += points.length;
					faces += surfaces.length;
					if (vertices > 4096 || faces > 2048) throw new Error("Scene exceeds 4096 vertices or 2048 faces");
					const world = Array.from(points, (p) => {
						const [a, b, c] = tuple(p, 3, 3, "Mesh vertex");
						const x = number(a),
							y = number(b),
							z = number(c, -16384, 1500);
						const scale = 1600 / (1600 - z);
						return { x, y, z, screen: `${(960 + x * scale).toFixed(3)},${(540 + y * scale).toFixed(3)}` };
					});
					const layers = Array.from(surfaces, (face) => {
						const ids = tuple(face, 3, 64, "Mesh face");
						indices += ids.length;
						if (indices > 16384) throw new Error("Scene exceeds 16384 face indices");
						const corners = Array.from(ids, (id) => {
							const point = typeof id === "number" && Number.isInteger(id) && world[id];
							if (!point) throw new Error("Mesh faces need valid zero-based vertex indices");
							return point;
						});
						let nx = 0,
							ny = 0,
							nz = 0,
							depth = 0;
						let prev = corners.at(-1);
						if (!prev) throw new Error("Missing mesh face vertices");
						for (const p of corners) {
							nx += (prev.y - p.y) * (prev.z + p.z);
							ny += (prev.z - p.z) * (prev.x + p.x);
							nz += (prev.x - p.x) * (prev.y + p.y);
							depth += p.z;
							prev = p;
						}
						const length = Math.hypot(nx, ny, nz);
						const diffuse = length ? Math.abs(-3 * nx - 4 * ny + 5 * nz) / (length * Math.sqrt(50)) : 0;
						const light = 0.3 + 0.7 * Math.min(1, diffuse);
						return {
							depth: depth / corners.length,
							tag: `<polygon points="${corners.map((p) => p.screen).join(" ")}" fill="${paint(fill, light)}" opacity="${number(opacity ?? 1, 0, 1)}"/>`,
						};
					});
					layers.sort((a, b) => a.depth - b.depth);
					svg.push(layers.map((face) => face.tag).join(""));
					break;
				}
				default:
					throw new Error("Use rect, circle, path, text or mesh");
			}
		} catch (error) {
			throw new Error(
				`Command ${svg.length + 1}: ${error instanceof Error ? error.message : "Invalid drawing"}`,
			);
		}
	}
	const defs = Array.from(definitions, ([body, id]) => `<linearGradient id="${id}" ${body}`).join("");
	return (defs ? `<defs>${defs}</defs>` : "") + svg.join("");
}
