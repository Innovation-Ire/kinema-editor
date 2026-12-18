import { createHmac } from "node:crypto";
import { opendir, realpath } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { MediaError } from "./contracts.ts";
import { openContained, within } from "./files.ts";
import type { MediaService } from "./service.ts";

const types: Record<string, string> = {
	".mp4": "video/mp4",
	".mov": "video/quicktime",
	".m4a": "audio/mp4",
	".webm": "video/webm",
	".mkv": "video/x-matroska",
	".wav": "audio/wav",
	".mp3": "audio/mpeg",
	".flac": "audio/flac",
	".avi": "video/x-msvideo",
	".mxf": "application/mxf",
};
export type RootContext = { userId: string };
export type ApprovedRootOptions = {
	media: MediaService<RootContext>;
	roots: readonly string[];
	/** Stable host secret; keeps root IDs opaque and stable across restarts. */
	identityKey: string;
	/** Must verify owner status; importing host-local bytes is not ordinary editor permission. */
	assertOwner(context: RootContext): Promise<void>;
};
function relativePath(value: string, empty = false): string {
	if (empty && value === "") return value;
	if (
		!value ||
		value.length > 2048 ||
		value.split("/").some((part) => !part || part === "." || part === "..") ||
		/^[A-Za-z]:/.test(value) ||
		[...value].some((c) => c === "\\" || c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
	)
		throw new MediaError("invalid_path", "Use a relative path beneath an approved root.");
	return value;
}
export class ApprovedMediaRoots {
	private readonly roots: { id: string; name: string; path: string }[];
	constructor(private readonly options: ApprovedRootOptions) {
		if (options.identityKey.length < 32)
			throw new Error("Root identity key must contain at least 32 characters.");
		this.roots = [...new Set(options.roots.map((path) => resolve(path)))].map((path, index) => ({
			id: createHmac("sha256", options.identityKey).update(path).digest("hex"),
			name: `Approved root ${index + 1}`,
			path,
		}));
	}
	async list(context: RootContext, projectId: string) {
		await this.authorize(context, projectId);
		return this.roots.map(({ id, name }) => ({ id, name }));
	}
	private async authorize(context: RootContext, projectId: string) {
		await this.options.assertOwner(context);
		await this.options.media.options.authorize(context, projectId, "import");
	}
	private async locate(id: string, relative: string, directory = false) {
		const root = this.roots.find((entry) => entry.id === id);
		if (!root) throw new MediaError("not_found", "Approved root not found.");
		const canonical = await realpath(root.path);
		const candidate = await realpath(join(canonical, relativePath(relative, directory)));
		if (!within(canonical, candidate))
			throw new MediaError("invalid_path", "Path escapes the approved root.");
		return { root: canonical, candidate };
	}
	async entries(context: RootContext, projectId: string, id: string, relative = "") {
		await this.authorize(context, projectId);
		const { candidate } = await this.locate(id, relative, true);
		const entries: { name: string; relativePath: string; kind: "directory" | "media" }[] = [];
		let scanned = 0;
		let truncated = false;
		const directory = await opendir(candidate);
		for await (const entry of directory) {
			if (++scanned > 2000 || entries.length >= 200) {
				truncated = true;
				break;
			}
			if (
				entry.isSymbolicLink() ||
				(!entry.isDirectory() && (!entry.isFile() || !types[extname(entry.name).toLowerCase()]))
			)
				continue;
			try {
				relativePath(entry.name);
			} catch {
				continue;
			}
			entries.push({
				name: entry.name,
				relativePath: relative ? `${relative}/${entry.name}` : entry.name,
				kind: entry.isDirectory() ? "directory" : "media",
			});
		}
		return { entries: entries.sort((a, b) => a.name.localeCompare(b.name)), truncated };
	}
	async import(context: RootContext, projectId: string, id: string, relative: string, signal?: AbortSignal) {
		await this.authorize(context, projectId);
		const { root, candidate } = await this.locate(id, relative);
		const type = types[extname(relative).toLowerCase()];
		if (!type) throw new MediaError("invalid_type", "Unsupported original media type.");
		const file = await openContained(candidate, [root]);
		await file.close();
		await this.authorize(context, projectId);
		return this.options.media.importFile(context, projectId, candidate, type, signal);
	}
	async relink(
		context: RootContext,
		projectId: string,
		mediaId: string,
		id: string,
		relative: string,
		signal?: AbortSignal,
	) {
		await this.authorize(context, projectId);
		const { root, candidate } = await this.locate(id, relative);
		const file = await openContained(candidate, [root]);
		await file.close();
		return this.options.media.relink(context, projectId, mediaId, candidate, signal);
	}
}
