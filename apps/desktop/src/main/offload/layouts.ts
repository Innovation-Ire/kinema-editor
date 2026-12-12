// Camera card layouts: how Kinema recognises a camera's card and which of its
// files are clips. Pluggable: a new camera is one more CardLayout in LAYOUTS.
// Pure Node (no Electron), so test/offload-layouts.test.ts runs it on a folder.
//
// The copy is never limited to the clips: an offload copies every file on the
// card (minus macOS's own metadata), so the camera's index files, proxies and
// stills survive too. The layout only picks what uploads to Kinema.
import { lstat, readdir, stat } from "node:fs/promises";
import { basename, extname, join, posix } from "node:path";

export type CardFile = {
	/** Relative to the card root, with forward slashes. */
	relPath: string;
	sizeBytes: number;
	mtimeMs: number;
};

export type CardClip = CardFile & {
	/** Metadata files that belong to the clip (the camera writes them next to it). */
	sidecars: string[];
};

export type CardLayout = {
	id: string;
	name: string;
	/** A cheap check on a freshly mounted volume: stats a few paths, never walks it. */
	matches(root: string): Promise<boolean>;
	/** The clips among the card's files (`files` is every file on the card). */
	clips(files: CardFile[]): CardClip[];
};

export type CardScan = {
	layout: { id: string; name: string };
	clips: CardClip[];
	/** Everything to copy. */
	files: CardFile[];
};

const dirExists = async (path: string) => (await stat(path).catch(() => null))?.isDirectory() === true;

/**
 * Where Sony bodies put the clip folder: PRIVATE/M4ROOT/CLIP on SD cards, and
 * M4ROOT/CLIP at the root of CFexpress Type A cards (with PRIVATE/DATABASE
 * beside it).
 */
const SONY_CLIP_DIRS = ["PRIVATE/M4ROOT/CLIP", "M4ROOT/CLIP"];

/**
 * Sony XAVC (FX3, FX6, FX30, A7S III, Venice's XAVC cards…): clips are
 * <clip dir>/C0001.MP4, each with a C0001M01.XML metadata sidecar
 * (timecode, camera, UMID, gamma; apps/cli/lib/camera.ts reads it at upload).
 */
export const SONY_XAVC: CardLayout = {
	id: "sony-xavc",
	name: "Sony XAVC",
	async matches(root) {
		for (const dir of SONY_CLIP_DIRS) {
			const clipDir = join(root, ...dir.split("/"));
			if (!(await dirExists(clipDir))) continue;
			const names = await readdir(clipDir).catch(() => [] as string[]);
			const upper = new Set(names.map((n) => n.toUpperCase()));
			const hasClip = names.some(
				(n) =>
					extname(n).toUpperCase() === ".MP4" && upper.has(`${basename(n, extname(n)).toUpperCase()}M01.XML`),
			);
			if (hasClip) return true;
		}
		return false;
	},
	clips(files) {
		const byPath = new Map(files.map((f) => [f.relPath.toUpperCase(), f]));
		const clipDirs = new Set(SONY_CLIP_DIRS);
		const clips: CardClip[] = [];
		for (const file of files) {
			const dir = posix.dirname(file.relPath);
			if (!clipDirs.has(dir.toUpperCase())) continue;
			const ext = posix.extname(file.relPath);
			if (ext.toUpperCase() !== ".MP4") continue;
			const stem = posix.basename(file.relPath, ext);
			const sidecar = byPath.get(`${dir}/${stem}M01.XML`.toUpperCase());
			clips.push({ ...file, sidecars: sidecar ? [sidecar.relPath] : [] });
		}
		return clips.sort((a, b) => a.relPath.localeCompare(b.relPath));
	},
};

export const LAYOUTS: readonly CardLayout[] = [SONY_XAVC];

/** macOS writes these onto every volume it mounts; they are not the camera's. */
const SKIP_NAMES = new Set([
	".Spotlight-V100",
	".fseventsd",
	".Trashes",
	".TemporaryItems",
	".DocumentRevisions-V100",
	".DS_Store",
	".apdisk",
]);
export const isSystemName = (name: string) => SKIP_NAMES.has(name) || name.startsWith("._");

/** A card is small (tens of thousands of files at most); anything bigger isn't a camera card. */
const MAX_FILES = 50_000;

/** Every regular file on the card, sorted; symlinks are not followed. */
export async function listCardFiles(root: string): Promise<CardFile[]> {
	const files: CardFile[] = [];
	const walk = async (dir: string, rel: string): Promise<void> => {
		const entries = await readdir(dir, { withFileTypes: true });
		for (const entry of entries) {
			if (isSystemName(entry.name)) continue;
			const abs = join(dir, entry.name);
			const relPath = rel ? `${rel}/${entry.name}` : entry.name;
			if (entry.isDirectory()) await walk(abs, relPath);
			else if (entry.isFile()) {
				const st = await lstat(abs);
				files.push({ relPath, sizeBytes: st.size, mtimeMs: Math.trunc(st.mtimeMs) });
				if (files.length > MAX_FILES) throw new Error(`more than ${MAX_FILES} files; not a camera card`);
			}
		}
	};
	await walk(root, "");
	return files.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

/** The layout that recognises the volume, and its files and clips; null when none does or it has no clips. */
export async function scanCard(
	root: string,
	layouts: readonly CardLayout[] = LAYOUTS,
): Promise<CardScan | null> {
	for (const layout of layouts) {
		if (!(await layout.matches(root))) continue;
		const files = await listCardFiles(root);
		const clips = layout.clips(files);
		if (clips.length === 0) continue;
		return { layout: { id: layout.id, name: layout.name }, clips, files };
	}
	return null;
}

/** A clip's identity across mounts: its path, size and time on the card. */
export function clipKey(volumeName: string, clip: CardFile): string {
	return `${volumeName}\u0000${clip.relPath}\u0000${clip.sizeBytes}\u0000${clip.mtimeMs}`;
}

/** The default card name: the volume name plus the local date, e.g. "A042_2026-12-10". */
export function defaultCardName(volumeName: string, now = new Date()): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
	return `${sanitizeCardName(volumeName) || "Card"}_${date}`;
}

/** A card name that is safe as one folder name: no slashes, no leading dot, at most 100 characters. */
export function sanitizeCardName(name: string): string {
	return [...name]
		.map((ch) => (ch.charCodeAt(0) < 32 || ch === "/" || ch === "\\" || ch === ":" ? "_" : ch))
		.join("")
		.replace(/^[.\s]+/, "")
		.trim()
		.slice(0, 100);
}

/** True when `child` is `parent` or inside it (both absolute, already resolved). */
export function isInsidePath(parent: string, child: string): boolean {
	const p = parent.replace(/\/+$/, "");
	return child === p || child.startsWith(`${p}/`);
}
