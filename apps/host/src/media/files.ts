import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, link, mkdir, open, realpath, stat, unlink } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { MediaError } from "./contracts.ts";

export function within(root: string, path: string): boolean {
	const part = relative(root, path);
	return part === "" || (!isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`));
}
export function safeId(value: string): string {
	if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(value))
		throw new MediaError("invalid_id", "Invalid storage identifier.");
	return value;
}
export async function privateDirectory(path: string): Promise<string> {
	await mkdir(path, { recursive: true, mode: 0o700 });
	const canonical = await realpath(path);
	if (canonical !== resolve(path))
		throw new MediaError("unsafe_path", "Managed storage cannot contain symlinks.");
	return canonical;
}
/** Resolve first, open without following the final link, then compare the opened inode. */
export async function openContained(path: string, roots: readonly string[]): Promise<FileHandle> {
	const canonical = await realpath(path);
	const approved = (
		await Promise.all(
			roots.map(async (root) => {
				try {
					return await realpath(root);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
					throw error;
				}
			}),
		)
	).filter((root): root is string => root !== null);
	if (!approved.some((root) => within(root, canonical)))
		throw new MediaError("outside_root", "Media is outside approved roots.");
	const handle = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const [opened, current, again] = await Promise.all([handle.stat(), stat(canonical), realpath(path)]);
		if (!opened.isFile() || opened.ino !== current.ino || opened.dev !== current.dev || again !== canonical)
			throw new MediaError("changed_media", "Media changed during access.");
		// Linux resolves this to the actual opened inode even if a parent was renamed.
		if (process.platform === "linux") {
			const actual = await realpath(`/proc/self/fd/${handle.fd}`);
			if (!approved.some((root) => within(root, actual)))
				throw new MediaError("outside_root", "Opened media escaped approved roots.");
		}
		return handle;
	} catch (error) {
		await handle.close();
		throw error;
	}
}
export async function fingerprint(handle: FileHandle): Promise<string> {
	const before = await handle.stat();
	const hash = createHash("sha256");
	const buffer = Buffer.allocUnsafe(1024 * 1024);
	let offset = 0;
	for (;;) {
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
		if (!bytesRead) break;
		hash.update(buffer.subarray(0, bytesRead));
		offset += bytesRead;
	}
	const after = await handle.stat();
	if (
		before.size !== after.size ||
		before.mtimeMs !== after.mtimeMs ||
		before.ctimeMs !== after.ctimeMs ||
		offset !== after.size
	)
		throw new MediaError("changed_media", "Media changed while fingerprinting.");
	return hash.digest("hex");
}
export async function writeAll(handle: FileHandle, bytes: Uint8Array, position: number): Promise<void> {
	let offset = 0;
	while (offset < bytes.byteLength) {
		const result = await handle.write(bytes, offset, bytes.byteLength - offset, position + offset);
		if (!result.bytesWritten) throw new Error("Short filesystem write.");
		offset += result.bytesWritten;
	}
}
export async function copyHandle(
	source: FileHandle,
	destination: string,
	maxBytes: number,
	signal?: AbortSignal,
): Promise<string> {
	const target = await open(destination, "wx", 0o600);
	try {
		const before = await source.stat();
		if (before.size > maxBytes) throw new MediaError("size_limit", "Media exceeds the transfer limit.");
		const hash = createHash("sha256");
		const buffer = Buffer.allocUnsafe(1024 * 1024);
		let position = 0;
		for (;;) {
			signal?.throwIfAborted();
			const { bytesRead } = await source.read(buffer, 0, buffer.length, position);
			if (!bytesRead) break;
			if (position + bytesRead > maxBytes)
				throw new MediaError("size_limit", "Media exceeds the transfer limit.");
			await writeAll(target, buffer.subarray(0, bytesRead), position);
			hash.update(buffer.subarray(0, bytesRead));
			position += bytesRead;
		}
		const after = await source.stat();
		if (
			before.size !== position ||
			before.size !== after.size ||
			before.mtimeMs !== after.mtimeMs ||
			before.ctimeMs !== after.ctimeMs
		)
			throw new MediaError("changed_media", "Original changed during copy.");
		await target.sync();
		return hash.digest("hex");
	} finally {
		await target.close();
	}
}
/** Hard-link promotion is atomic and cannot replace an existing immutable object. */
export async function promoteFile(
	temporary: string,
	destination: string,
	expectedHash: string,
): Promise<void> {
	try {
		await link(temporary, destination);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		const existing = await open(destination, constants.O_RDONLY | constants.O_NOFOLLOW);
		try {
			if ((await fingerprint(existing)) !== expectedHash)
				throw new MediaError("artifact_collision", "Existing immutable object differs.");
		} finally {
			await existing.close();
		}
	}
	await unlink(temporary);
}
