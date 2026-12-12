// The workspace index: node:sqlite (WAL) at `<dataDir>/index.sqlite`.
//
// - workspaces: each opened folder and the Kinema folders made for it.
// - files: the current state of every indexed path (its size, mtime and
//   fingerprint, the video it is linked to, whether it is missing, the last
//   error).
// - videos: every video the indexer created, including ones whose file has
//   since changed or gone ("retired"), so stacks can be ordered and restarts
//   never duplicate a video.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { FolderKind } from "./config.ts";

export type WorkspaceRow = {
	id: string;
	root: string;
	name: string;
	/** The top-level Kinema folder named after the workspace. */
	folderId: string | null;
	/** One Kinema folder per configured folder ("" is the workspace root: the top-level folder). */
	folders: WorkspaceFolderRow[];
	updatedAt: number;
};

export type WorkspaceFolderRow = { path: string; kind: FolderKind; folderId: string | null };

export type FileRow = {
	workspaceId: string;
	relPath: string;
	size: number;
	mtimeMs: number;
	fingerprint: string | null;
	videoId: string | null;
	kind: FolderKind;
	folder: string;
	stack: string | null;
	version: number | null;
	variant: string | null;
	missing: boolean;
	error: string | null;
	updatedAt: number;
};

export type VideoRow = {
	videoId: string;
	workspaceId: string;
	relPath: string;
	kind: FolderKind;
	folder: string;
	stack: string | null;
	/** The number from the file name (final_3 -> 3); null for raw clips. */
	number: number | null;
	/** 0 for the first video of a number; +1 each time a file of that number is re-rendered. */
	generation: number;
	/** The variant label the video was created with in Kinema. */
	variant: string | null;
	fingerprint: string;
	size: number;
	mtimeMs: number;
	/** The upload was completed (the file is linked). */
	uploaded: boolean;
	/** Its file changed or was replaced: kept for history, no longer the path's video. */
	retired: boolean;
	createdAt: number;
};

type Row = Record<string, unknown>;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS workspaces (
	id TEXT PRIMARY KEY,
	root TEXT NOT NULL,
	name TEXT NOT NULL,
	folder_id TEXT,
	folders TEXT NOT NULL DEFAULT '[]',
	updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS files (
	workspace_id TEXT NOT NULL,
	rel_path TEXT NOT NULL,
	size INTEGER NOT NULL,
	mtime_ms REAL NOT NULL,
	fingerprint TEXT,
	video_id TEXT,
	kind TEXT NOT NULL,
	folder TEXT NOT NULL DEFAULT '',
	stack TEXT,
	version INTEGER,
	variant TEXT,
	missing INTEGER NOT NULL DEFAULT 0,
	error TEXT,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (workspace_id, rel_path)
);
CREATE INDEX IF NOT EXISTS files_video ON files (video_id);
CREATE TABLE IF NOT EXISTS videos (
	video_id TEXT PRIMARY KEY,
	workspace_id TEXT NOT NULL,
	rel_path TEXT NOT NULL,
	kind TEXT NOT NULL,
	folder TEXT NOT NULL DEFAULT '',
	stack TEXT,
	number INTEGER,
	generation INTEGER NOT NULL DEFAULT 0,
	variant TEXT,
	fingerprint TEXT NOT NULL,
	size INTEGER NOT NULL,
	mtime_ms REAL NOT NULL,
	uploaded INTEGER NOT NULL DEFAULT 0,
	retired INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS videos_stack ON videos (workspace_id, folder, stack);
CREATE INDEX IF NOT EXISTS videos_path ON videos (workspace_id, rel_path);
`;

const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

function toWorkspace(row: Row): WorkspaceRow {
	let folders: WorkspaceFolderRow[] = [];
	try {
		const parsed: unknown = JSON.parse(String(row.folders ?? "[]"));
		if (Array.isArray(parsed)) folders = parsed as WorkspaceFolderRow[];
	} catch {
		// A damaged list only costs re-creating the folders.
	}
	return {
		id: String(row.id),
		root: String(row.root),
		name: String(row.name),
		folderId: str(row.folder_id),
		folders,
		updatedAt: Number(row.updated_at),
	};
}

function toFile(row: Row): FileRow {
	return {
		workspaceId: String(row.workspace_id),
		relPath: String(row.rel_path),
		size: Number(row.size),
		mtimeMs: Number(row.mtime_ms),
		fingerprint: str(row.fingerprint),
		videoId: str(row.video_id),
		kind: row.kind === "raw" ? "raw" : "cut",
		folder: String(row.folder ?? ""),
		stack: str(row.stack),
		version: num(row.version),
		variant: str(row.variant),
		missing: Number(row.missing) === 1,
		error: str(row.error),
		updatedAt: Number(row.updated_at),
	};
}

function toVideo(row: Row): VideoRow {
	return {
		videoId: String(row.video_id),
		workspaceId: String(row.workspace_id),
		relPath: String(row.rel_path),
		kind: row.kind === "raw" ? "raw" : "cut",
		folder: String(row.folder ?? ""),
		stack: str(row.stack),
		number: num(row.number),
		generation: Number(row.generation ?? 0),
		variant: str(row.variant),
		fingerprint: String(row.fingerprint),
		size: Number(row.size),
		mtimeMs: Number(row.mtime_ms),
		uploaded: Number(row.uploaded) === 1,
		retired: Number(row.retired) === 1,
		createdAt: Number(row.created_at),
	};
}

export class IndexStore {
	readonly path: string;
	private readonly db: DatabaseSync;

	constructor(dataDir: string) {
		mkdirSync(dataDir, { recursive: true });
		this.path = join(dataDir, "index.sqlite");
		this.db = new DatabaseSync(this.path);
		this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
		this.db.exec(SCHEMA);
	}

	close(): void {
		if (this.db.isOpen) this.db.close();
	}

	private all(sql: string, ...params: SQLInputValue[]): Row[] {
		return this.db.prepare(sql).all(...params) as Row[];
	}

	private get(sql: string, ...params: SQLInputValue[]): Row | undefined {
		return this.db.prepare(sql).get(...params) as Row | undefined;
	}

	private run(sql: string, ...params: SQLInputValue[]): void {
		this.db.prepare(sql).run(...params);
	}

	// Workspaces -----------------------------------------------------------------

	getWorkspace(id: string): WorkspaceRow | null {
		const row = this.get("SELECT * FROM workspaces WHERE id = ?", id);
		return row ? toWorkspace(row) : null;
	}

	listWorkspaces(): WorkspaceRow[] {
		return this.all("SELECT * FROM workspaces ORDER BY name").map(toWorkspace);
	}

	putWorkspace(ws: Omit<WorkspaceRow, "updatedAt">): void {
		this.run(
			`INSERT INTO workspaces (id, root, name, folder_id, folders, updated_at) VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT (id) DO UPDATE SET root = excluded.root, name = excluded.name,
				folder_id = excluded.folder_id, folders = excluded.folders, updated_at = excluded.updated_at`,
			ws.id,
			ws.root,
			ws.name,
			ws.folderId,
			JSON.stringify(ws.folders),
			Date.now(),
		);
	}

	// Files ----------------------------------------------------------------------

	getFile(workspaceId: string, relPath: string): FileRow | null {
		const row = this.get("SELECT * FROM files WHERE workspace_id = ? AND rel_path = ?", workspaceId, relPath);
		return row ? toFile(row) : null;
	}

	listFiles(workspaceId: string): FileRow[] {
		return this.all("SELECT * FROM files WHERE workspace_id = ? ORDER BY rel_path", workspaceId).map(toFile);
	}

	fileForVideo(videoId: string): FileRow | null {
		const row = this.get("SELECT * FROM files WHERE video_id = ? LIMIT 1", videoId);
		return row ? toFile(row) : null;
	}

	putFile(file: Omit<FileRow, "updatedAt">): void {
		this.run(
			`INSERT INTO files (workspace_id, rel_path, size, mtime_ms, fingerprint, video_id, kind, folder, stack,
				version, variant, missing, error, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT (workspace_id, rel_path) DO UPDATE SET size = excluded.size, mtime_ms = excluded.mtime_ms,
				fingerprint = excluded.fingerprint, video_id = excluded.video_id, kind = excluded.kind,
				folder = excluded.folder, stack = excluded.stack, version = excluded.version,
				variant = excluded.variant, missing = excluded.missing, error = excluded.error,
				updated_at = excluded.updated_at`,
			file.workspaceId,
			file.relPath,
			file.size,
			file.mtimeMs,
			file.fingerprint,
			file.videoId,
			file.kind,
			file.folder,
			file.stack,
			file.version,
			file.variant,
			file.missing ? 1 : 0,
			file.error,
			Date.now(),
		);
	}

	setFileMissing(workspaceId: string, relPath: string, missing: boolean): void {
		this.run(
			"UPDATE files SET missing = ?, updated_at = ? WHERE workspace_id = ? AND rel_path = ?",
			missing ? 1 : 0,
			Date.now(),
			workspaceId,
			relPath,
		);
	}

	setFileError(workspaceId: string, relPath: string, error: string | null): void {
		this.run(
			"UPDATE files SET error = ?, updated_at = ? WHERE workspace_id = ? AND rel_path = ?",
			error,
			Date.now(),
			workspaceId,
			relPath,
		);
	}

	deleteFile(workspaceId: string, relPath: string): void {
		this.run("DELETE FROM files WHERE workspace_id = ? AND rel_path = ?", workspaceId, relPath);
	}

	/** Missing files of a workspace with this fingerprint (a file that moved). */
	missingByFingerprint(workspaceId: string, fingerprint: string): FileRow[] {
		return this.all(
			"SELECT * FROM files WHERE workspace_id = ? AND fingerprint = ? AND missing = 1 AND video_id IS NOT NULL",
			workspaceId,
			fingerprint,
		).map(toFile);
	}

	// Videos ---------------------------------------------------------------------

	getVideo(videoId: string): VideoRow | null {
		const row = this.get("SELECT * FROM videos WHERE video_id = ?", videoId);
		return row ? toVideo(row) : null;
	}

	putVideo(video: VideoRow): void {
		this.run(
			`INSERT INTO videos (video_id, workspace_id, rel_path, kind, folder, stack, number, generation, variant,
				fingerprint, size, mtime_ms, uploaded, retired, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT (video_id) DO UPDATE SET workspace_id = excluded.workspace_id, rel_path = excluded.rel_path,
				kind = excluded.kind, folder = excluded.folder, stack = excluded.stack, number = excluded.number,
				generation = excluded.generation, variant = excluded.variant, fingerprint = excluded.fingerprint,
				size = excluded.size, mtime_ms = excluded.mtime_ms, uploaded = excluded.uploaded,
				retired = excluded.retired`,
			video.videoId,
			video.workspaceId,
			video.relPath,
			video.kind,
			video.folder,
			video.stack,
			video.number,
			video.generation,
			video.variant,
			video.fingerprint,
			video.size,
			video.mtimeMs,
			video.uploaded ? 1 : 0,
			video.retired ? 1 : 0,
			video.createdAt,
		);
	}

	deleteVideo(videoId: string): void {
		this.run("DELETE FROM videos WHERE video_id = ?", videoId);
		this.run("UPDATE files SET video_id = NULL WHERE video_id = ?", videoId);
	}

	/** Every video of one stack (retired ones included), oldest first. */
	stackVideos(workspaceId: string, folder: string, stack: string): VideoRow[] {
		return this.all(
			"SELECT * FROM videos WHERE workspace_id = ? AND folder = ? AND stack = ? ORDER BY created_at, rowid",
			workspaceId,
			folder,
			stack,
		).map(toVideo);
	}

	countVideos(workspaceId: string): number {
		const row = this.get(
			`SELECT count(*) AS n FROM files WHERE workspace_id = ? AND video_id IS NOT NULL AND missing = 0`,
			workspaceId,
		);
		return Number(row?.n ?? 0);
	}

	countMissing(workspaceId: string): number {
		const row = this.get(
			"SELECT count(*) AS n FROM files WHERE workspace_id = ? AND video_id IS NOT NULL AND missing = 1",
			workspaceId,
		);
		return Number(row?.n ?? 0);
	}
}
