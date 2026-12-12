// Copy a card to <destination>/<card name>/ and verify every copy.
//
// Copy: each file streams from the card in 4 MiB chunks through SHA-256 into
// `<path>.kinema-partial` (the next chunk is read while the last one is
// written), is fsynced, renamed into place and given the card's mtime. The
// manifest is rewritten after every file, so an offload stopped for any
// reason (card pulled, drive full, app quit) resumes at the first file that
// wasn't finished; a half-copied file starts again from its first byte.
//
// Verify: once every file is copied, each copy is read back from the
// destination and hashed again. The offload is "verified" only when every
// copy's hash equals the hash of the bytes read from the card; anything else
// is reported file by file and never called safe.
//
// Note: the read-back goes through the OS's file cache. Every copy is fsynced
// first, and on a card larger than free RAM the cache can't hold the copy,
// but a small offload may be read back from memory. Node has no F_NOCACHE.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { type FileHandle, mkdir, open, rename, rm, stat, statfs, utimes } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { OffloadProblemCode } from "../../shared/bridge.ts";
import type { CardFile } from "./layouts.ts";
import { type ManifestFile, type OffloadManifest, readManifest, writeManifest } from "./manifest.ts";

export const PARTIAL_SUFFIX = ".kinema-partial";
const MiB = 1024 ** 2;
/** Space kept free on the destination beyond what the copy needs. */
const SPACE_MARGIN_BYTES = 64 * MiB;

export class OffloadError extends Error {
	constructor(
		readonly code: OffloadProblemCode,
		message: string,
		readonly path: string | null = null,
	) {
		super(message);
		this.name = "OffloadError";
	}
}

export type OffloadPlan = {
	sourceRoot: string;
	copyRoot: string;
	card: OffloadManifest["card"];
	files: CardFile[];
	/** Paths (relative) of the files that are clips. */
	clips: ReadonlySet<string>;
};

export type ProgressEvent = {
	phase: "copying" | "verifying";
	bytesDone: number;
	bytesTotal: number;
	filesDone: number;
	filesTotal: number;
	currentFile: string | null;
	bytesPerSecond: number | null;
	etaSeconds: number | null;
};

export type RunOptions = {
	signal?: AbortSignal;
	onProgress?(event: ProgressEvent): void;
	/** Called after every manifest write. */
	onManifest?(manifest: OffloadManifest): void;
	chunkBytes?: number;
	progressEveryMs?: number;
	/** Free bytes at the destination (tests); statfs by default. */
	freeBytes?(path: string): Promise<number | null>;
	now?(): number;
};

const code = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code ?? "";
const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** What a failed read from the card means. */
export function sourceProblem(error: unknown, sourceRoot: string, path: string): OffloadError {
	if (error instanceof OffloadError) return error;
	if (!existsSync(sourceRoot)) {
		return new OffloadError("card_removed", "The card was removed before the copy finished.", path);
	}
	if (code(error) === "EACCES" || code(error) === "EPERM") {
		return new OffloadError("permission_denied", `Kinema can't read ${path} on the card.`, path);
	}
	if (["ENXIO", "ENODEV", "EIO"].includes(code(error))) {
		return new OffloadError("card_removed", `The card stopped responding while reading ${path}.`, path);
	}
	return new OffloadError("io_error", `Couldn't read ${path} from the card: ${reason(error)}`, path);
}

/** What a failed write (or read-back) at the destination means. */
export function destinationProblem(error: unknown, copyRoot: string, path: string): OffloadError {
	if (error instanceof OffloadError) return error;
	const c = code(error);
	if (c === "ENOSPC" || c === "EDQUOT") {
		return new OffloadError("destination_full", "The destination drive is full.", path);
	}
	if (c === "EACCES" || c === "EPERM" || c === "EROFS") {
		return new OffloadError(
			"permission_denied",
			`Kinema can't write to ${dirname(join(copyRoot, path))}.`,
			path,
		);
	}
	if (!existsSync(dirname(copyRoot)) || c === "ENXIO" || c === "ENODEV") {
		return new OffloadError("destination_missing", "The destination drive was disconnected.", path);
	}
	return new OffloadError("io_error", `Couldn't write ${path}: ${reason(error)}`, path);
}

async function defaultFreeBytes(path: string): Promise<number | null> {
	try {
		const s = await statfs(path);
		return s.bavail * s.bsize;
	} catch {
		return null;
	}
}

/**
 * The manifest to continue from: the one already at the copy root merged
 * with what is on the card now. A file keeps its finished state only if its
 * size and time on the card are unchanged and its copy is still there at
 * full size; a mismatched copy is copied again.
 */
export async function prepareManifest(plan: OffloadPlan, now = Date.now()): Promise<OffloadManifest> {
	let existing: OffloadManifest | null;
	try {
		existing = await readManifest(plan.copyRoot);
	} catch (error) {
		throw new OffloadError("io_error", reason(error), null);
	}
	if (existing && existing.card.volumeName !== plan.card.volumeName) {
		throw new OffloadError(
			"io_error",
			`${plan.copyRoot} already holds an offload of card ${existing.card.volumeName}; choose another card name.`,
			null,
		);
	}
	const previous = new Map((existing?.files ?? []).map((f) => [f.path, f]));
	const files: ManifestFile[] = [];
	const copySize = async (path: string) => (await stat(join(plan.copyRoot, path)).catch(() => null))?.size;
	for (const f of plan.files) {
		const prev = previous.get(f.relPath);
		previous.delete(f.relPath);
		const keep =
			prev &&
			prev.sizeBytes === f.sizeBytes &&
			prev.mtimeMs === f.mtimeMs &&
			(prev.status === "copied" || prev.status === "verified") &&
			prev.sha256 &&
			(await copySize(f.relPath)) === f.sizeBytes;
		files.push(
			keep
				? { ...prev, clip: plan.clips.has(f.relPath) }
				: {
						path: f.relPath,
						sizeBytes: f.sizeBytes,
						mtimeMs: f.mtimeMs,
						clip: plan.clips.has(f.relPath),
						status: "pending",
						sha256: null,
						copiedAt: null,
						verifiedSha256: null,
						verifiedAt: null,
					},
		);
	}
	// Copies from an earlier run of files no longer on the card stay on record while they exist.
	for (const prev of previous.values()) {
		if (
			(prev.status === "copied" || prev.status === "verified") &&
			(await copySize(prev.path)) === prev.sizeBytes
		)
			files.push(prev);
	}
	return {
		version: 1,
		kind: "kinema-offload",
		card: plan.card,
		hashAlgorithm: "sha256",
		state: "copying",
		createdAt: existing?.createdAt ?? now,
		updatedAt: now,
		totals: { files: 0, bytes: 0, verified: 0, mismatched: 0 },
		files,
	};
}

class Meter {
	private readonly startedAt: number;
	private moved = 0;
	constructor(private readonly now: () => number) {
		this.startedAt = now();
	}
	add(bytes: number) {
		this.moved += bytes;
	}
	rate(): number | null {
		const seconds = (this.now() - this.startedAt) / 1000;
		return seconds >= 1 && this.moved > 0 ? this.moved / seconds : null;
	}
}

type Tagged = { side: "source" | "destination"; error: unknown };
const tag = (side: Tagged["side"]) => (error: unknown) => Promise.reject({ side, error } satisfies Tagged);
const isTagged = (value: unknown): value is Tagged =>
	typeof value === "object" && value !== null && "side" in value && "error" in value;

/** Streams one file card → partial copy, hashing what it reads. Returns the hex SHA-256. */
async function copyOne(
	plan: OffloadPlan,
	file: ManifestFile,
	opts: Required<Pick<RunOptions, "chunkBytes">> & RunOptions,
	onBytes: (n: number) => void,
): Promise<string> {
	const source = join(plan.sourceRoot, file.path);
	const target = join(plan.copyRoot, file.path);
	const partial = `${target}${PARTIAL_SUFFIX}`;
	let src: FileHandle | null = null;
	let dst: FileHandle | null = null;
	let writing: Promise<unknown> = Promise.resolve();
	try {
		src = await open(source, "r").catch(tag("source"));
		await mkdir(dirname(target), { recursive: true }).catch(tag("destination"));
		dst = await open(partial, "w").catch(tag("destination"));
		const hash = createHash("sha256");
		const buffers = [Buffer.allocUnsafe(opts.chunkBytes), Buffer.allocUnsafe(opts.chunkBytes)];
		let position = 0;
		for (let i = 0; ; i ^= 1) {
			if (opts.signal?.aborted) throw new OffloadError("cancelled", "The offload was stopped.", file.path);
			const buffer = buffers[i] as Buffer;
			const { bytesRead } = await src.read(buffer, 0, buffer.length, position).catch(tag("source"));
			if (bytesRead === 0) break;
			hash.update(buffer.subarray(0, bytesRead));
			await writing;
			const handle = dst;
			const at = position;
			writing = handle.write(buffer, 0, bytesRead, at).catch(tag("destination"));
			writing.catch(() => undefined);
			position += bytesRead;
			onBytes(bytesRead);
		}
		await writing;
		if (position !== file.sizeBytes) {
			throw new OffloadError(
				"io_error",
				`${file.path} is ${position} bytes on the card now, not ${file.sizeBytes}; it changed while copying.`,
				file.path,
			);
		}
		await dst.sync().catch(tag("destination"));
		await dst.close().catch(tag("destination"));
		dst = null;
		await src.close().catch(() => undefined);
		src = null;
		await rename(partial, target).catch(tag("destination"));
		const mtime = new Date(file.mtimeMs);
		await utimes(target, mtime, mtime).catch(() => undefined);
		return hash.digest("hex");
	} catch (error) {
		await writing.catch(() => undefined);
		await dst?.close().catch(() => undefined);
		await src?.close().catch(() => undefined);
		await rm(partial, { force: true }).catch(() => undefined);
		if (isTagged(error)) {
			throw error.side === "source"
				? sourceProblem(error.error, plan.sourceRoot, file.path)
				: destinationProblem(error.error, plan.copyRoot, file.path);
		}
		throw error;
	}
}

/** Reads a copy back and hashes it. */
async function hashCopy(
	plan: OffloadPlan,
	file: ManifestFile,
	opts: Required<Pick<RunOptions, "chunkBytes">> & RunOptions,
	onBytes: (n: number) => void,
): Promise<{ sha256: string; sizeBytes: number }> {
	const path = join(plan.copyRoot, file.path);
	let handle: FileHandle | null = null;
	try {
		handle = await open(path, "r");
		const hash = createHash("sha256");
		const buffer = Buffer.allocUnsafe(opts.chunkBytes);
		let position = 0;
		for (;;) {
			if (opts.signal?.aborted) throw new OffloadError("cancelled", "The offload was stopped.", file.path);
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
			if (bytesRead === 0) break;
			hash.update(buffer.subarray(0, bytesRead));
			position += bytesRead;
			onBytes(bytesRead);
		}
		return { sha256: hash.digest("hex"), sizeBytes: position };
	} catch (error) {
		if (code(error) === "ENOENT" && existsSync(plan.copyRoot)) return { sha256: "", sizeBytes: 0 };
		throw destinationProblem(error, plan.copyRoot, file.path);
	} finally {
		await handle?.close().catch(() => undefined);
	}
}

/**
 * Copies what the manifest still lacks, then verifies every copy. Resolves
 * with the final manifest (state "verified", or "failed" with the
 * mismatched files marked); rejects with an OffloadError when it stops early,
 * after saving the manifest.
 */
export async function runOffload(plan: OffloadPlan, options: RunOptions = {}): Promise<OffloadManifest> {
	const now = options.now ?? Date.now;
	const opts = { ...options, chunkBytes: options.chunkBytes ?? 4 * MiB };
	const every = options.progressEveryMs ?? 250;
	try {
		await mkdir(plan.copyRoot, { recursive: true });
	} catch (error) {
		throw destinationProblem(error, plan.copyRoot, "");
	}
	const manifest = await prepareManifest(plan, now());
	const save = async () => {
		try {
			await writeManifest(plan.copyRoot, manifest, now());
		} catch (error) {
			throw destinationProblem(error, plan.copyRoot, "kinema-offload.json");
		}
		options.onManifest?.(manifest);
	};

	const pending = manifest.files.filter((f) => f.status === "pending");
	const need = pending.reduce((sum, f) => sum + f.sizeBytes, 0);
	if (need > 0) {
		const free = await (options.freeBytes ?? defaultFreeBytes)(plan.copyRoot);
		if (free !== null && free < need + SPACE_MARGIN_BYTES) {
			await save();
			throw new OffloadError(
				"destination_full",
				`The destination has ${formatGB(free)} free; this card needs ${formatGB(need)}.`,
				null,
			);
		}
	}
	await save();

	// Copy
	const bytesTotal = manifest.files.reduce((sum, f) => sum + f.sizeBytes, 0);
	const filesTotal = manifest.files.length;
	let bytesDone = bytesTotal - need;
	let filesDone = filesTotal - pending.length;
	let meter = new Meter(now);
	let last = 0;
	const emit = (phase: ProgressEvent["phase"], currentFile: string | null, force = false) => {
		if (!options.onProgress) return;
		const t = now();
		if (!force && t - last < every) return;
		last = t;
		const rate = meter.rate();
		options.onProgress({
			phase,
			bytesDone,
			bytesTotal,
			filesDone,
			filesTotal,
			currentFile,
			bytesPerSecond: rate,
			etaSeconds: rate ? Math.ceil((bytesTotal - bytesDone) / rate) : null,
		});
	};
	for (const file of pending) {
		emit("copying", file.path, true);
		const sha256 = await copyOne(plan, file, opts, (n) => {
			bytesDone += n;
			meter.add(n);
			emit("copying", file.path);
		}).catch(async (error: unknown) => {
			await save().catch(() => undefined);
			throw error;
		});
		Object.assign(file, {
			status: "copied",
			sha256,
			copiedAt: now(),
			verifiedSha256: null,
			verifiedAt: null,
		});
		filesDone += 1;
		await save();
	}
	emit("copying", null, true);

	// Verify
	manifest.state = "verifying";
	await save();
	const toVerify = manifest.files.filter((f) => f.status === "copied");
	bytesDone = bytesTotal - toVerify.reduce((sum, f) => sum + f.sizeBytes, 0);
	filesDone = filesTotal - toVerify.length;
	meter = new Meter(now);
	for (const file of toVerify) {
		emit("verifying", file.path, true);
		const read = await hashCopy(plan, file, opts, (n) => {
			bytesDone += n;
			meter.add(n);
			emit("verifying", file.path);
		}).catch(async (error: unknown) => {
			await save().catch(() => undefined);
			throw error;
		});
		const ok = read.sizeBytes === file.sizeBytes && read.sha256 === file.sha256;
		Object.assign(file, {
			status: ok ? "verified" : "mismatch",
			verifiedSha256: read.sha256 || null,
			verifiedAt: now(),
		});
		filesDone += 1;
		await save();
	}
	emit("verifying", null, true);
	manifest.state = manifest.files.every((f) => f.status === "verified") ? "verified" : "failed";
	await save();
	return manifest;
}

function formatGB(bytes: number): string {
	return `${(bytes / 1e9).toFixed(bytes < 10e9 ? 2 : 1)} GB`;
}
