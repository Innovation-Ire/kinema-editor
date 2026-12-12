// Local persistence: ~/.kinema/config.json, installed LUTs in ~/.kinema/luts/
// and one JSON state file per source file in ~/.kinema/uploads/. A state file is rewritten (atomically) after
// every uploaded part, so `kinema resume` continues from the last part that
// finished, even after a crash, Ctrl-C or the Mac sleeping.

import { createHash } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import type { FileRole, ResolutionTier, VideoKind } from "#shared/contract.ts";
import type { Sha256State } from "#worker/storage/sha256.ts";

export function kinemaHome(): string {
	return process.env.KINEMA_HOME ?? join(homedir(), ".kinema");
}

export function uploadsDir(): string {
	return join(kinemaHome(), "uploads");
}

export function lutsDir(): string {
	return join(kinemaHome(), "luts");
}

export function proxyCacheDir(): string {
	return process.env.KINEMA_CACHE ?? join(homedir(), "Library", "Caches", "kinema");
}

function writeJsonAtomic(path: string, value: unknown): void {
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(value, null, "\t")}\n`);
	renameSync(tmp, path);
}

// ---------------------------------------------------------------------------
// Config

export type Config = {
	/** Server for Cloudflare Access sign-in (`kinema login`). */
	server?: string;
	/** Server whose key `kinema login --key` stored (the key itself is in the Keychain). */
	apiServer?: string;
	/** Default LUT for log footage, a copy in ~/.kinema/luts/ (`kinema lut set`). */
	lut?: string;
};

export function configPath(): string {
	return join(kinemaHome(), "config.json");
}

export function loadConfig(): Config {
	const path = configPath();
	if (!existsSync(path)) return {};
	return JSON.parse(readFileSync(path, "utf8")) as Config;
}

export function saveConfig(config: Config): void {
	mkdirSync(kinemaHome(), { recursive: true });
	writeJsonAtomic(configPath(), config);
}

// ---------------------------------------------------------------------------
// Default LUT

/**
 * Copies a .cube LUT into ~/.kinema/luts/ (replacing one of the same name) and
 * makes it the default for log footage. Returns the installed path.
 */
export function installDefaultLut(path: string): string {
	const from = resolve(path);
	if (!existsSync(from)) throw new Error(`LUT not found: ${from}`);
	if (extname(from).toLowerCase() !== ".cube") throw new Error(`not a .cube file: ${from}`);
	if (!/^LUT_3D_SIZE\s+\d+/m.test(readFileSync(from, "utf8"))) {
		throw new Error(`not a 3D .cube LUT (no LUT_3D_SIZE line): ${from}`);
	}
	mkdirSync(lutsDir(), { recursive: true });
	const to = join(lutsDir(), basename(from));
	if (to !== from) copyFileSync(from, to);
	saveConfig({ ...loadConfig(), lut: to });
	return to;
}

// ---------------------------------------------------------------------------
// Upload state

/**
 * One upload of one file (the proxy or the source). The format is v1's plus
 * optional fields (`method`, `hash`, `sha256`), so state files the v1 CLI
 * wrote resume as they are, and older CLIs ignore the new fields: `uploadId` is
 * the storage (R2) multipart upload id, which v2 addresses directly as
 * /uploads/:uploadId.
 */
export type RoleUpload = {
	/** Local file being uploaded for this role. */
	path: string;
	filename: string;
	contentType: string;
	sizeBytes: number;
	mtimeMs: number;
	/** Object key in storage (informational; v2 addresses the upload by uploadId). */
	key: string;
	uploadId: string;
	partSizeBytes: number;
	partCount: number;
	/** Part number -> ETag for every part R2 has confirmed. */
	etags: Record<string, string>;
	completed: boolean;
	/** "put": sent whole in one request (no parts). Absent: multipart (every v1 upload). */
	method?: "multipart" | "put";
	/**
	 * SHA-256 of the parts read so far, in order (1..through), saved with the
	 * parts so a resumed upload continues the hash. Absent in older state
	 * files, which complete without a sha256.
	 */
	hash?: { through: number; state: Sha256State };
	/** The whole file's hex SHA-256, once every part has been read; sent when completing. */
	sha256?: string;
};

export type UploadState = {
	version: 1;
	id: string;
	server: string;
	/** The folder id (the field predates folders being called folders; v1 state files have it too). */
	projectId: string;
	kind: VideoKind;
	title: string;
	/** null: the server's default (a new version or variant takes its stack's tier). */
	resolutionTier: ResolutionTier | null;
	/** Create the video as a new version of this video (POST /videos/:id/versions). */
	versionOf: string | null;
	/** Create the video as a variant of this video (POST /videos/:id/variants). Absent in v1 files. */
	variantOf?: string | null;
	/** Variant label for the new video. Absent in v1 files. */
	variant?: string | null;
	/**
	 * Idempotency-Key for creating the video, saved before the request, so a
	 * crash between the create and saving its id can't make a second video.
	 */
	createKey?: string;
	/** Set once the Kinema video exists. */
	videoId: string | null;
	source: { path: string; sizeBytes: number; mtimeMs: number };
	/** Whether a review copy is part of this upload (false with --no-proxy). */
	withProxy: boolean;
	/** --lut, applied to log footage in place of the default LUT. */
	lut: string | null;
	/** --no-lut: never apply a LUT, not even the default. Absent in older state files. */
	noLut?: boolean;
	/**
	 * --force-lut: apply `lut` even when the clip isn't detected as log (log
	 * footage without a camera sidecar). Absent in older state files.
	 */
	forceLut?: boolean;
	uploads: Partial<Record<FileRole, RoleUpload>>;
	createdAt: number;
	updatedAt: number;
};

/** A state file is keyed by the source file's path, size and mtime. */
export function stateIdFor(path: string, sizeBytes: number, mtimeMs: number): string {
	return createHash("sha256")
		.update(`${resolve(path)}\n${sizeBytes}\n${mtimeMs}`)
		.digest("hex")
		.slice(0, 20);
}

export function statePath(id: string): string {
	return join(uploadsDir(), `${id}.json`);
}

export function loadState(id: string): UploadState | null {
	const path = statePath(id);
	if (!existsSync(path)) return null;
	return JSON.parse(readFileSync(path, "utf8")) as UploadState;
}

export function saveState(state: UploadState): void {
	mkdirSync(uploadsDir(), { recursive: true });
	state.updatedAt = Date.now();
	writeJsonAtomic(statePath(state.id), state);
}

export function listStates(): UploadState[] {
	const dir = uploadsDir();
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((name) => name.endsWith(".json"))
		.map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")) as UploadState)
		.sort((a, b) => a.createdAt - b.createdAt);
}

/** Roles this upload still has to finish, in upload order (review copy first). */
export function rolesToUpload(state: UploadState): FileRole[] {
	const roles: FileRole[] = state.withProxy ? ["proxy", "source"] : ["source"];
	return roles.filter((role) => !state.uploads[role]?.completed);
}

export function isDone(state: UploadState): boolean {
	return state.videoId !== null && rolesToUpload(state).length === 0;
}
