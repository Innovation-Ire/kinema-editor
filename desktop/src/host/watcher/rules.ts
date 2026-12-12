// Which files of a workspace become Kinema videos, and how a file name maps to
// a stack, a version and a variant. Pure functions; the docs quote these rules.
//
// 1. Paths are relative to the workspace root, with `/` separators.
// 2. A file is ignored when any `ignore` pattern matches its path or any folder
//    above it. Patterns are glob-ish: `*` is any run of characters within one
//    path segment, `?` one such character, `**` any number of whole segments
//    (`**/` may match none). A pattern without `/` matches the name at any
//    depth (`*.part`); a pattern with `/` matches from the workspace root
//    (`cinescratch/**`). Default: hidden files and folders, `.kinema/**`,
//    `cinescratch/**`, and partial-download/temp names (`*.part`, `*.tmp`,
//    `*.crdownload`, `._*`, …).
// 3. Its extension must be one of `extensions` (case-insensitive).
// 4. It must be inside one of the configured `folders` (the deepest matching
//    folder wins; `.` is the whole workspace). Files elsewhere are not indexed.
// 5. In a `raw` folder every file is one raw video: no stack, version or
//    variant; the title is the file name without its extension.
// 6. In a `cut` folder the file name without its extension (the stem) is
//    matched against `naming.pattern` (default below):
//      final_3.mp4             -> stack "final", version 3, no variant
//      final_3_steel_blue.mov  -> stack "final", version 3, variant "Steel blue"
//      teaser_v2.mp4           -> stack "teaser", version 2
//      Launch film v10.mov     -> stack "Launch film", version 10
//      final_3_4k.mp4          -> stack "final", version 3, variant "4k"
//      trailer.mp4             -> stack "trailer", version 1 (no number: its own stack, version 1)
//      2024-06-01.mp4          -> stack "2024-06-01", version 1 (the stack needs a letter)
//    The default pattern reads the LAST number that ends the name or is
//    followed by a separator and a suffix, so `cut_2024_final_3` is stack
//    "cut_2024_final", version 3. A file in a subfolder keeps the subfolder in
//    its stack: `output/teasers/final_2.mp4` is stack "teasers/final" (a
//    different stack from `output/final_2.mp4`). The title is the stem.
// 7. Variant suffixes become labels with variantLabel(): `naming.variantNames`
//    overrides first (exact key, then lower-cased), otherwise `_`, `-` and `.`
//    become spaces and the first letter is capitalised ("steel_blue" ->
//    "Steel blue", "LUT_A" -> "LUT A"). Labels are cut to 60 characters.
//
// A custom `naming.pattern` may use any of the groups: without `stack` the
// stem is the stack, without `version` the version is 1, without `variant`
// there is none. A pattern that doesn't match falls back to rule 6's "its own
// stack, version 1".
import { posix } from "node:path";
import { DEFAULT_NAMING_PATTERN, type FolderKind, type WorkspaceConfig } from "./config.ts";

export type Classified = {
	kind: FolderKind;
	/** The configured folder path the file belongs to ("raws", "output"; "" for the workspace root). */
	folder: string;
	/** Stack identity within the folder, including any subfolders below it; null for raw clips. */
	stack: string | null;
	/** The number from the file name (1 when there is none); null for raw clips. */
	version: number | null;
	/** The variant label ("Steel blue"), or null for a bare render or a raw clip. */
	variant: string | null;
	/** The file name without its extension. */
	title: string;
};

/** Kinema's longest variant name. */
export const MAX_VARIANT_LENGTH = 60;
/** Kinema's longest video title. */
export const MAX_TITLE_LENGTH = 200;

// ---------------------------------------------------------------------------
// Glob-ish ignore patterns

const globCache = new Map<string, RegExp>();

/** Compiles one ignore pattern (see rule 2) to a RegExp over a relative path. */
export function globToRegExp(pattern: string): RegExp {
	const cached = globCache.get(pattern);
	if (cached) return cached;
	let glob = pattern.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
	const anchored = glob.includes("/");
	glob = glob.replace(/^\/+/, "");
	let source = "";
	for (let i = 0; i < glob.length; i++) {
		const ch = glob[i] as string;
		if (ch === "*") {
			if (glob[i + 1] === "*") {
				const before = i === 0 || glob[i - 1] === "/";
				const after = glob[i + 2] === "/" || i + 2 === glob.length;
				if (before && after) {
					if (glob[i + 2] === "/") {
						source += "(?:.*/)?";
						i += 2;
					} else {
						source += ".*";
						i += 1;
					}
					continue;
				}
				source += "[^/]*";
				i += 1;
				continue;
			}
			source += "[^/]*";
		} else if (ch === "?") {
			source += "[^/]";
		} else {
			source += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
		}
	}
	// A trailing `/**` also matches the folder itself.
	source = source.replace(/\/\.\*$/, "(?:/.*)?");
	const regex = new RegExp(anchored ? `^${source}$` : `^(?:.*/)?${source}$`);
	globCache.set(pattern, regex);
	return regex;
}

/** True when an ignore pattern matches the path or any folder above it. */
export function isIgnored(relPath: string, ignore: readonly string[]): boolean {
	if (ignore.length === 0) return false;
	const regexes = ignore.map(globToRegExp);
	const parts = relPath.split("/");
	for (let n = 1; n <= parts.length; n++) {
		const prefix = parts.slice(0, n).join("/");
		if (regexes.some((r) => r.test(prefix))) return true;
	}
	return false;
}

// ---------------------------------------------------------------------------
// Folders, extensions, names

/** The configured folder a path is in: the deepest one whose path is a prefix. */
export function folderFor(
	relPath: string,
	config: WorkspaceConfig,
): WorkspaceConfig["folders"][number] | null {
	let best: WorkspaceConfig["folders"][number] | null = null;
	for (const folder of config.folders) {
		const inside = folder.path === "" || relPath.startsWith(`${folder.path}/`);
		if (inside && (best === null || folder.path.length > best.path.length)) best = folder;
	}
	return best;
}

/** Lower-cased extension without the dot ("" when there is none). */
export function extensionOf(relPath: string): string {
	const ext = posix.extname(relPath);
	return ext ? ext.slice(1).toLowerCase() : "";
}

/** The file name without its extension. */
export function stemOf(relPath: string): string {
	const base = posix.basename(relPath);
	const ext = posix.extname(base);
	return ext ? base.slice(0, -ext.length) : base;
}

/** "steel_blue" -> "Steel blue", unless `variantNames` overrides the suffix (rule 7). */
export function variantLabel(suffix: string, variantNames: Record<string, string> = {}): string {
	const override = variantNames[suffix] ?? variantNames[suffix.toLowerCase()];
	if (override?.trim()) return override.trim().slice(0, MAX_VARIANT_LENGTH);
	const words = suffix.replace(/[_.\-\s]+/g, " ").trim();
	// Only the first letter changes case: "steel_blue" -> "Steel blue", "LUT_A" -> "LUT A".
	const label = words ? words.charAt(0).toUpperCase() + words.slice(1) : suffix.trim();
	return label.slice(0, MAX_VARIANT_LENGTH).trim();
}

const patternCache = new Map<string, RegExp | null>();

function compilePattern(source: string): RegExp | null {
	if (!patternCache.has(source)) {
		try {
			patternCache.set(source, new RegExp(source, "u"));
		} catch {
			patternCache.set(source, null);
		}
	}
	return patternCache.get(source) ?? null;
}

/** Stack, version and variant suffix of a cut's stem (rule 6), before labelling. */
export function parseCutName(
	stem: string,
	pattern: string = DEFAULT_NAMING_PATTERN,
): { stack: string; version: number; variant: string | null } {
	const regex = compilePattern(pattern) ?? compilePattern(DEFAULT_NAMING_PATTERN);
	const groups = regex?.exec(stem)?.groups;
	if (!groups) return { stack: stem, version: 1, variant: null };
	const stack = groups.stack?.trim() || stem;
	const n = groups.version === undefined ? 1 : Number.parseInt(groups.version, 10);
	const variant = groups.variant?.trim() || null;
	return { stack, version: Number.isSafeInteger(n) && n >= 0 ? n : 1, variant };
}

/**
 * Classifies a workspace-relative path, or returns null when the file is not
 * indexed (ignored, not a video extension, or outside every configured folder).
 */
export function classify(relPath: string, config: WorkspaceConfig): Classified | null {
	const path = relPath.replaceAll("\\", "/").replace(/^\.\//, "");
	if (!path || path.endsWith("/")) return null;
	if (!config.extensions.includes(extensionOf(path))) return null;
	if (isIgnored(path, config.ignore)) return null;
	const folder = folderFor(path, config);
	if (!folder) return null;

	const title =
		stemOf(path).trim().slice(0, MAX_TITLE_LENGTH) || posix.basename(path).slice(0, MAX_TITLE_LENGTH);
	if (folder.kind === "raw") {
		return { kind: "raw", folder: folder.path, stack: null, version: null, variant: null, title };
	}

	const parsed = parseCutName(stemOf(path), config.naming.pattern);
	const inFolder = folder.path === "" ? path : path.slice(folder.path.length + 1);
	const subdir = posix.dirname(inFolder);
	return {
		kind: "cut",
		folder: folder.path,
		stack: subdir === "." ? parsed.stack : `${subdir}/${parsed.stack}`,
		version: parsed.version,
		variant: parsed.variant === null ? null : variantLabel(parsed.variant, config.naming.variantNames),
		title,
	};
}

/** True when a directory (relative path) can be skipped entirely while walking. */
export function isIgnoredDir(relDir: string, config: WorkspaceConfig): boolean {
	return isIgnored(relDir, config.ignore);
}

const CONTENT_TYPES: Record<string, string> = {
	mp4: "video/mp4",
	m4v: "video/x-m4v",
	mov: "video/quicktime",
	mxf: "application/mxf",
	mkv: "video/x-matroska",
	webm: "video/webm",
	avi: "video/x-msvideo",
	mts: "video/mp2t",
	m2ts: "video/mp2t",
	ts: "video/mp2t",
	mpg: "video/mpeg",
	mpeg: "video/mpeg",
	"3gp": "video/3gpp",
	wmv: "video/x-ms-wmv",
	flv: "video/x-flv",
	ogv: "video/ogg",
	dv: "video/dv",
};

/** MIME type for an upload, from the extension. */
export function contentTypeFor(relPath: string): string {
	return CONTENT_TYPES[extensionOf(relPath)] ?? "application/octet-stream";
}
