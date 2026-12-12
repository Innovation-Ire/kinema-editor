// The workspaces the user opened (userData/workspaces.json). A workspace is a
// folder; its id is derived from its real path so reopening it maps to the
// same local Kinema folder.
import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import type { HostWorkspace } from "../shared/host-protocol.ts";
import { writeFileAtomically } from "./atomic-file.ts";

export function workspaceIdFor(realRoot: string): string {
	return `ws_${createHash("sha256").update(realRoot).digest("base64url").slice(0, 16)}`;
}

/** The workspace for a folder (or a file's folder when `path` is a file). */
export function workspaceFor(path: string): HostWorkspace {
	let root = realpathSync(path);
	if (!statSync(root).isDirectory()) throw new Error(`${path} is not a folder`);
	root = root.replace(/\/+$/, "") || "/";
	if (root === "/" || root === realpathSync(process.env.HOME ?? "/")) {
		throw new Error("Pick a project folder, not your home folder or the disk root.");
	}
	return { id: workspaceIdFor(root), root, name: basename(root) };
}

export class WorkspaceList {
	private items: HostWorkspace[] = [];
	constructor(private readonly file: string) {}

	async load(): Promise<HostWorkspace[]> {
		try {
			const parsed = JSON.parse(await readFile(this.file, "utf8")) as { workspaces?: HostWorkspace[] };
			this.items = (parsed.workspaces ?? []).filter((w) => {
				try {
					return workspaceFor(w.root).id === w.id;
				} catch {
					return false; // moved or deleted since; forget it
				}
			});
		} catch {
			this.items = [];
		}
		return this.list();
	}

	list(): HostWorkspace[] {
		return this.items.map((w) => ({ ...w }));
	}

	get(id: string): HostWorkspace | undefined {
		return this.items.find((w) => w.id === id);
	}

	async add(workspace: HostWorkspace): Promise<HostWorkspace> {
		if (!this.items.some((w) => w.id === workspace.id)) {
			this.items.push(workspace);
			await this.save();
		}
		return workspace;
	}

	async remove(id: string): Promise<boolean> {
		const before = this.items.length;
		this.items = this.items.filter((w) => w.id !== id);
		if (this.items.length === before) return false;
		await this.save();
		return true;
	}

	private async save(): Promise<void> {
		await writeFileAtomically(
			this.file,
			`${JSON.stringify({ version: 1, workspaces: this.items }, null, "\t")}\n`,
		);
	}
}

/**
 * The folder to open as a workspace for a path from a deep link or the
 * presenter: a folder itself, or for a file the project above it (a file in
 * raws/ or output/ belongs to the folder that holds those).
 */
export function workspaceRootFor(path: string): string {
	const real = realpathSync(path);
	if (statSync(real).isDirectory()) return real;
	const dir = dirname(real);
	return ["raws", "output"].includes(basename(dir)) ? dirname(dir) : dir;
}
