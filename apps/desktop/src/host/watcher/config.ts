// Workspace configuration: `<workspace>/.kinema/workspace.json`.
//
// The file is created with the defaults the first time a workspace is opened;
// it is the ONLY file Kinema ever writes inside a workspace. A file that exists
// but can't be used (bad JSON, wrong types, a pattern that doesn't compile) is
// never overwritten: the workspace runs on the defaults and the error is
// reported, so the person (or agent) can fix the file.
//
// Every top-level key is optional in the file: a missing key takes its default,
// and so does a missing key inside `naming`. Keys of the wrong type are errors.
//
// {
//   "version": 1,
//   "folders": [                        // which subfolders are indexed, and as what
//     { "path": "raws", "kind": "raw" },   // camera footage: one raw video per file
//     { "path": "output", "kind": "cut" }  // renders: stacks of versions and variants
//   ],                                  // optional "name": the Kinema folder's name (default: path)
//   "extensions": ["mp4", "mov", …],    // video file extensions, case-insensitive, no dot
//   "ignore": ["**/.*", …],             // glob-ish patterns (see rules.ts) for files never indexed
//   "naming": {
//     "pattern": "…",                   // RegExp source matched against a cut's file name without
//                                       // its extension; named groups stack, version, variant
//     "variantNames": { "steel_blue": "Steel blue" }, // suffix -> variant label overrides
//     "unlabelledVariant": "Original"   // label for a bare render joining a version that
//                                       // already has labelled variants
//   },
//   "stabilityMs": 2000                 // a file is indexed once its size and mtime have not
//                                       // changed for this long (renders still being written wait)
// }
import { randomBytes } from "node:crypto";
import { link, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type FolderKind = "raw" | "cut";

export type WorkspaceFolderConfig = { path: string; kind: FolderKind; name?: string };

export type NamingConfig = {
	/** RegExp source with named groups `stack`, `version` and `variant`, matched against a cut's file stem. */
	pattern: string;
	/** Raw suffix ("steel_blue") -> variant label ("Steel blue"). Looked up exactly, then lower-cased. */
	variantNames: Record<string, string>;
	/** Label used when a bare render arrives in a version that already has labelled variants. */
	unlabelledVariant: string;
};

export type WorkspaceConfig = {
	version: 1;
	folders: WorkspaceFolderConfig[];
	extensions: string[];
	ignore: string[];
	naming: NamingConfig;
	stabilityMs: number;
};

/** Directory and file of the workspace config, relative to the workspace root. */
export const CONFIG_DIR = ".kinema";
export const CONFIG_FILE = "workspace.json";

/**
 * Default cut naming pattern, matched against the file name without its extension:
 *
 *   <stack><sep>[v|V]<version>[<sep><variant>]
 *
 * - `<sep>` is one or more of space, `_`, `-`, `.`.
 * - `<version>` is 1 to 6 digits: the LAST number in the name that is followed by
 *   nothing or by a separator and a variant suffix.
 * - `<stack>` is everything before it and must contain a letter (so a bare date
 *   like `2024-06-01` is never read as stack "2024-06", version 1).
 * - `<variant>` (optional) starts with a letter or digit: `final_3_steel_blue`,
 *   `final_3_4k`.
 *
 * Names that don't match are their own stack at version 1 (`trailer.mp4`).
 */
export const DEFAULT_NAMING_PATTERN =
	"^(?<stack>.*[A-Za-z].*?)[ _.\\-]+[vV]?(?<version>\\d{1,6})(?:[ _.\\-]+(?<variant>[A-Za-z0-9].*))?$";

/** Video containers indexed by default. `ts` is left out on purpose: it is also TypeScript. */
export const DEFAULT_EXTENSIONS = [
	"mp4",
	"mov",
	"m4v",
	"mxf",
	"mkv",
	"webm",
	"avi",
	"mts",
	"m2ts",
	"mpg",
	"mpeg",
	"3gp",
	"wmv",
	"flv",
	"ogv",
	"dv",
];

/** Hidden files and folders, Kinema's own folder, render scratch folders (cinescratch), and partial downloads or temp files. */
export const DEFAULT_IGNORE = [
	"**/.*",
	".kinema/**",
	"cinescratch/**",
	"**/._*",
	"*.part",
	"*.partial",
	"*.tmp",
	"*.temp",
	"*.crdownload",
	"*.download",
	"*~",
];

export const DEFAULT_WORKSPACE_CONFIG: WorkspaceConfig = {
	version: 1,
	folders: [
		{ path: "raws", kind: "raw" },
		{ path: "output", kind: "cut" },
	],
	extensions: DEFAULT_EXTENSIONS,
	ignore: DEFAULT_IGNORE,
	naming: {
		pattern: DEFAULT_NAMING_PATTERN,
		variantNames: {},
		unlabelledVariant: "Original",
	},
	stabilityMs: 2000,
};

/** A deep copy of the defaults, safe to mutate. */
export function defaultWorkspaceConfig(): WorkspaceConfig {
	return structuredClone(DEFAULT_WORKSPACE_CONFIG);
}

export type LoadedWorkspaceConfig = {
	config: WorkspaceConfig;
	/** Absolute path of `.kinema/workspace.json`. */
	path: string;
	/** True when this call wrote the defaults because no file existed. */
	created: boolean;
	/** Why the file couldn't be used (the defaults apply), or null. */
	error: string | null;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** `./raws/` -> `raws`; `.` and `` mean the workspace root (""). Null for paths leaving the root. */
export function normalizeFolderPath(path: string): string | null {
	const parts: string[] = [];
	for (const part of path.replaceAll("\\", "/").split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") return null;
		parts.push(part);
	}
	if (path.startsWith("/")) return null;
	return parts.join("/");
}

/**
 * Validates a parsed workspace.json. Missing keys take their defaults; anything
 * else that is wrong is an error (and the whole file is then ignored).
 */
export function parseWorkspaceConfig(value: unknown): { config: WorkspaceConfig } | { error: string } {
	if (!isRecord(value)) return { error: "workspace.json must contain a JSON object." };
	const config = defaultWorkspaceConfig();

	if (value.version !== undefined && value.version !== 1) {
		return { error: `Unsupported version ${JSON.stringify(value.version)}; use 1.` };
	}

	if (value.folders !== undefined) {
		if (!Array.isArray(value.folders)) return { error: "folders must be an array." };
		const folders: WorkspaceFolderConfig[] = [];
		for (const [i, entry] of value.folders.entries()) {
			if (!isRecord(entry)) return { error: `folders[${i}] must be an object.` };
			if (typeof entry.path !== "string") return { error: `folders[${i}].path must be a string.` };
			const path = normalizeFolderPath(entry.path);
			if (path === null) return { error: `folders[${i}].path must stay inside the workspace.` };
			if (entry.kind !== "raw" && entry.kind !== "cut") {
				return { error: `folders[${i}].kind must be "raw" or "cut".` };
			}
			if (entry.name !== undefined && (typeof entry.name !== "string" || entry.name.trim() === "")) {
				return { error: `folders[${i}].name must be a non-empty string.` };
			}
			if (folders.some((f) => f.path === path)) return { error: `folders[${i}].path is listed twice.` };
			folders.push({
				path,
				kind: entry.kind,
				...(typeof entry.name === "string" ? { name: entry.name.trim().slice(0, 120) } : {}),
			});
		}
		config.folders = folders;
	}

	if (value.extensions !== undefined) {
		if (
			!Array.isArray(value.extensions) ||
			value.extensions.some((e) => typeof e !== "string" || !e.trim())
		) {
			return { error: "extensions must be an array of non-empty strings." };
		}
		config.extensions = [
			...new Set((value.extensions as string[]).map((e) => e.trim().replace(/^\./, "").toLowerCase())),
		];
	}

	if (value.ignore !== undefined) {
		if (!Array.isArray(value.ignore) || value.ignore.some((e) => typeof e !== "string" || !e.trim())) {
			return { error: "ignore must be an array of non-empty strings." };
		}
		config.ignore = (value.ignore as string[]).map((e) => e.trim());
	}

	if (value.naming !== undefined) {
		const naming = value.naming;
		if (!isRecord(naming)) return { error: "naming must be an object." };
		if (naming.pattern !== undefined) {
			if (typeof naming.pattern !== "string") return { error: "naming.pattern must be a string." };
			try {
				new RegExp(naming.pattern, "u");
			} catch (error) {
				return { error: `naming.pattern doesn't compile: ${(error as Error).message}` };
			}
			config.naming.pattern = naming.pattern;
		}
		if (naming.variantNames !== undefined) {
			if (!isRecord(naming.variantNames)) return { error: "naming.variantNames must be an object." };
			const names: Record<string, string> = {};
			for (const [key, label] of Object.entries(naming.variantNames)) {
				if (typeof label !== "string" || !label.trim()) {
					return { error: `naming.variantNames.${key} must be a non-empty string.` };
				}
				names[key] = label.trim();
			}
			config.naming.variantNames = names;
		}
		if (naming.unlabelledVariant !== undefined) {
			if (typeof naming.unlabelledVariant !== "string" || !naming.unlabelledVariant.trim()) {
				return { error: "naming.unlabelledVariant must be a non-empty string." };
			}
			config.naming.unlabelledVariant = naming.unlabelledVariant.trim();
		}
	}

	if (value.stabilityMs !== undefined) {
		if (
			typeof value.stabilityMs !== "number" ||
			!Number.isFinite(value.stabilityMs) ||
			value.stabilityMs < 0
		) {
			return { error: "stabilityMs must be a number of milliseconds, 0 or more." };
		}
		config.stabilityMs = value.stabilityMs;
	}

	return { config };
}

/**
 * Reads `<root>/.kinema/workspace.json`. When it doesn't exist, writes the
 * defaults there (pretty JSON, atomically, never clobbering a file that
 * appeared meanwhile). An unusable file is left as it is: the defaults apply
 * and `error` says why.
 */
export async function loadWorkspaceConfig(root: string): Promise<LoadedWorkspaceConfig> {
	const dir = join(root, CONFIG_DIR);
	const path = join(dir, CONFIG_FILE);

	// Two rounds: if another writer creates the file between our read and our
	// write, the no-clobber link fails with EEXIST and we read theirs.
	for (let attempt = 0; attempt < 2; attempt++) {
		let text: string | null = null;
		try {
			text = await readFile(path, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				return { config: defaultWorkspaceConfig(), path, created: false, error: readError(error) };
			}
		}

		if (text !== null) {
			let parsed: unknown;
			try {
				parsed = JSON.parse(text);
			} catch (error) {
				return {
					config: defaultWorkspaceConfig(),
					path,
					created: false,
					error: `workspace.json isn't valid JSON: ${(error as Error).message}`,
				};
			}
			const result = parseWorkspaceConfig(parsed);
			if ("error" in result) {
				return { config: defaultWorkspaceConfig(), path, created: false, error: result.error };
			}
			return { config: result.config, path, created: false, error: null };
		}

		const config = defaultWorkspaceConfig();
		try {
			// Not recursive: a workspace root that doesn't exist must not be created.
			await mkdir(dir).catch((error: NodeJS.ErrnoException) => {
				if (error.code !== "EEXIST") throw error;
			});
			const tmp = join(dir, `.${CONFIG_FILE}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
			await writeFile(tmp, `${JSON.stringify(config, null, "\t")}\n`, { flag: "wx" });
			try {
				// link() is an atomic create-if-absent: the full file appears at once, or not at all.
				await link(tmp, path);
			} finally {
				await unlink(tmp).catch(() => {});
			}
			return { config, path, created: true, error: null };
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
			return {
				config,
				path,
				created: false,
				error: `Couldn't create workspace.json: ${(error as Error).message}`,
			};
		}
	}
	return { config: defaultWorkspaceConfig(), path, created: false, error: "workspace.json kept changing." };
}

function readError(error: unknown): string {
	return `Couldn't read workspace.json: ${(error as Error).message}`;
}
