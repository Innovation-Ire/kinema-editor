// Capability tokens for kinema-local://media/<token>[/<file>]. Chromium neither
// enforces CORS on the custom scheme nor tells the handler who is asking, so a
// URL must be unguessable and must name exactly one file (or one directory's
// direct children, for an HLS playlist and its segments). Tokens are issued
// only for paths inside an opened workspace or a host-owned media root,
// checked after resolving symlinks, and revoked with their workspace.
import { randomBytes } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, sep } from "node:path";

export type TokenScope =
	| { kind: "workspace"; id: string; root: string }
	| { kind: "media-root"; root: string };

type Entry = { path: string; directory: boolean; scope: TokenScope };

export class MediaTokenError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "MediaTokenError";
	}
}

/** True when `child` is `root` or inside it (both already real paths). */
export function isInside(root: string, child: string): boolean {
	const rel = relative(root, child);
	return rel === "" || (!!rel && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function real(path: string): string | null {
	try {
		return realpathSync(path);
	} catch {
		return null;
	}
}

export class MediaTokens {
	private readonly tokens = new Map<string, Entry>();
	private readonly workspaces = new Map<string, string>();
	private readonly mediaRoots = new Set<string>();

	/** Registers an opened workspace's root (resolved to its real path). */
	addWorkspace(id: string, root: string): void {
		const resolved = real(root);
		if (!resolved) throw new MediaTokenError(`workspace root ${root} doesn't exist`);
		this.workspaces.set(id, resolved);
	}

	/** Closes a workspace: forgets its root and revokes every token issued under it. */
	removeWorkspace(id: string): number {
		this.workspaces.delete(id);
		let revoked = 0;
		for (const [token, entry] of this.tokens) {
			if (entry.scope.kind === "workspace" && entry.scope.id === id) {
				this.tokens.delete(token);
				revoked++;
			}
		}
		return revoked;
	}

	addMediaRoot(root: string): void {
		const resolved = real(root);
		if (resolved) this.mediaRoots.add(resolved);
	}

	/**
	 * Issues a token for an absolute path. With `workspaceId` the path must be
	 * inside that workspace (a path in another workspace is refused); without,
	 * inside any opened workspace or media root.
	 */
	issue(path: string, options: { directory?: boolean; workspaceId?: string } = {}): string {
		if (!isAbsolute(path)) throw new MediaTokenError("path must be absolute");
		const resolved = real(path);
		if (!resolved) throw new MediaTokenError("no such file");
		const stat = statSync(resolved);
		const directory = options.directory === true;
		if (directory ? !stat.isDirectory() : !stat.isFile()) {
			throw new MediaTokenError(directory ? "not a directory" : "not a file");
		}
		const scope = this.scopeFor(resolved, options.workspaceId);
		if (!scope) throw new MediaTokenError("path is outside every opened workspace");
		const token = randomBytes(32).toString("base64url");
		this.tokens.set(token, { path: resolved, directory, scope });
		return token;
	}

	private scopeFor(resolved: string, workspaceId: string | undefined): TokenScope | null {
		if (workspaceId !== undefined) {
			const root = this.workspaces.get(workspaceId);
			return root && isInside(root, resolved) ? { kind: "workspace", id: workspaceId, root } : null;
		}
		for (const [id, root] of this.workspaces) {
			if (isInside(root, resolved)) return { kind: "workspace", id, root };
		}
		for (const root of this.mediaRoots) if (isInside(root, resolved)) return { kind: "media-root", root };
		return null;
	}

	/**
	 * The file a URL names: `<token>` for a file token, `<token>/<name>` for a
	 * direct child of a directory token. Re-checks containment at read time
	 * (a symlink swapped in after issuing is refused). null when refused.
	 */
	resolve(token: string, child?: string): string | null {
		const entry = this.tokens.get(token);
		if (!entry) return null;
		let candidate = entry.path;
		if (entry.directory) {
			if (!child || child !== basename(child) || child === "." || child === "..") return null;
			candidate = join(entry.path, child);
		} else if (child) {
			return null;
		}
		const resolved = real(candidate);
		if (!resolved) return null;
		const root = entry.scope.root;
		const still =
			entry.scope.kind === "workspace"
				? this.workspaces.get(entry.scope.id) === root
				: this.mediaRoots.has(root);
		if (!still || !isInside(root, resolved)) return null;
		if (entry.directory && !isInside(entry.path, resolved)) return null;
		return resolved;
	}

	revoke(token: string): boolean {
		return this.tokens.delete(token);
	}

	get size(): number {
		return this.tokens.size;
	}
}
