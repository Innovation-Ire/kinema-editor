// Window bounds and the last Kinema path, restored at launch. Pure parsing
// plus atomic write (a common Electron pattern).
import { readFile } from "node:fs/promises";
import { writeFileAtomically } from "./atomic-file.ts";

export type Bounds = { x: number; y: number; width: number; height: number };
export type WindowState = { bounds: Bounds; maximized: boolean; fullscreen: boolean; path?: string };

const MIN_WIDTH = 800; // window.ts minWidth
const MIN_HEIGHT = 520;
const MIN_VISIBLE_EDGE = 80;

const int = (value: unknown) =>
	typeof value === "number" && Number.isFinite(value) ? Math.round(value) : null;

export function parseWindowState(value: unknown): WindowState | null {
	if (!value || typeof value !== "object") return null;
	const v = value as Record<string, unknown>;
	const b = (v.bounds ?? {}) as Record<string, unknown>;
	const x = int(b.x);
	const y = int(b.y);
	const width = int(b.width);
	const height = int(b.height);
	if (
		x === null ||
		y === null ||
		width === null ||
		height === null ||
		width < MIN_WIDTH ||
		height < MIN_HEIGHT
	) {
		return null;
	}
	const path =
		typeof v.path === "string" && v.path.startsWith("/") && !v.path.startsWith("//") && v.path.length <= 2048
			? v.path
			: undefined;
	return {
		bounds: { x, y, width, height },
		maximized: v.maximized === true,
		fullscreen: v.fullscreen === true,
		...(path ? { path } : {}),
	};
}

export function boundsAreVisible(bounds: Bounds, workAreas: readonly Bounds[]): boolean {
	return workAreas.some((area) => {
		const w = Math.min(bounds.x + bounds.width, area.x + area.width) - Math.max(bounds.x, area.x);
		const h = Math.min(bounds.y + bounds.height, area.y + area.height) - Math.max(bounds.y, area.y);
		return w >= MIN_VISIBLE_EDGE && h >= MIN_VISIBLE_EDGE;
	});
}

export async function readWindowState(
	path: string,
	workAreas: readonly Bounds[],
): Promise<WindowState | null> {
	try {
		const state = parseWindowState(JSON.parse(await readFile(path, "utf8")));
		return state && boundsAreVisible(state.bounds, workAreas) ? state : null;
	} catch {
		return null;
	}
}

export async function writeWindowState(path: string, state: WindowState): Promise<void> {
	await writeFileAtomically(path, `${JSON.stringify(state)}\n`);
}
