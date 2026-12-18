import { isAbsolute } from "node:path";
import type { FolderKind } from "../../../desktop/src/host/watcher/config.ts";
import type { Queryable, Row } from "../db/pool.ts";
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

const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

function toWorkspace(row: Row): WorkspaceRow {
	let folders: WorkspaceFolderRow[] = [];
	try {
		const parsed: unknown = row.folders ?? [];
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
		missing: Boolean(row.missing),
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
		uploaded: Boolean(row.uploaded),
		retired: Boolean(row.retired),
		createdAt: Number(row.created_at),
	};
}

function validatePath(path: string) {
	if (
		isAbsolute(path) ||
		path.startsWith("\\") ||
		/^[a-z]:/i.test(path) ||
		path.includes("\0") ||
		path.split(/[\\/]/).includes("..")
	)
		throw new Error("Invalid relative watcher path");
}
export class PostgresWatcherIndex {
	readonly db: Queryable;
	constructor(db: Queryable) {
		this.db = db;
	}
	private async all(sql: string, ...params: unknown[]): Promise<Row[]> {
		let n = 0;
		return (
			await this.db.query(
				sql.replace(/\?/g, () => `$${++n}`),
				params,
			)
		).rows;
	}
	private async get(sql: string, ...params: unknown[]): Promise<Row | undefined> {
		return (await this.all(sql, ...params))[0];
	}
	private async run(sql: string, ...params: unknown[]): Promise<void> {
		await this.all(sql, ...params);
	}
	// Workspaces -----------------------------------------------------------------

	async getWorkspace(id: string): Promise<WorkspaceRow | null> {
		const row = await this.get("SELECT * FROM host_legacy_workspaces WHERE id = ?", id);
		return row ? toWorkspace(row) : null;
	}

	async listWorkspaces(): Promise<WorkspaceRow[]> {
		return (await this.all("SELECT * FROM host_legacy_workspaces ORDER BY name")).map(toWorkspace);
	}

	async putWorkspace(ws: Omit<WorkspaceRow, "updatedAt">): Promise<void> {
		await this.run(
			`INSERT INTO host_legacy_workspaces (id, root, name, folder_id, folders, updated_at) VALUES (?, ?, ?, ?, ?, ?)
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

	async getFile(workspaceId: string, relPath: string): Promise<FileRow | null> {
		const row = await this.get(
			"SELECT * FROM host_legacy_watch_files WHERE workspace_id = ? AND rel_path = ?",
			workspaceId,
			relPath,
		);
		return row ? toFile(row) : null;
	}

	async listFiles(workspaceId: string): Promise<FileRow[]> {
		return (
			await this.all(
				"SELECT * FROM host_legacy_watch_files WHERE workspace_id = ? ORDER BY rel_path",
				workspaceId,
			)
		).map(toFile);
	}

	async fileForVideo(videoId: string): Promise<FileRow | null> {
		const row = await this.get("SELECT * FROM host_legacy_watch_files WHERE video_id = ? LIMIT 1", videoId);
		return row ? toFile(row) : null;
	}

	async putFile(file: Omit<FileRow, "updatedAt">): Promise<void> {
		validatePath(file.relPath);
		await this.run(
			`INSERT INTO host_legacy_watch_files (workspace_id, rel_path, size, mtime_ms, fingerprint, video_id, kind, folder, stack,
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
			file.missing,
			file.error,
			Date.now(),
		);
	}

	async setFileMissing(workspaceId: string, relPath: string, missing: boolean): Promise<void> {
		await this.run(
			"UPDATE host_legacy_watch_files SET missing = ?, updated_at = ? WHERE workspace_id = ? AND rel_path = ?",
			missing,
			Date.now(),
			workspaceId,
			relPath,
		);
	}

	async setFileError(workspaceId: string, relPath: string, error: string | null): Promise<void> {
		await this.run(
			"UPDATE host_legacy_watch_files SET error = ?, updated_at = ? WHERE workspace_id = ? AND rel_path = ?",
			error,
			Date.now(),
			workspaceId,
			relPath,
		);
	}

	async deleteFile(workspaceId: string, relPath: string): Promise<void> {
		await this.run(
			"DELETE FROM host_legacy_watch_files WHERE workspace_id = ? AND rel_path = ?",
			workspaceId,
			relPath,
		);
	}

	/** Missing host_legacy_watch_files of a workspace with this fingerprint (a file that moved). */
	async missingByFingerprint(workspaceId: string, fingerprint: string): Promise<FileRow[]> {
		return (
			await this.all(
				"SELECT * FROM host_legacy_watch_files WHERE workspace_id = ? AND fingerprint = ? AND missing = true AND video_id IS NOT NULL",
				workspaceId,
				fingerprint,
			)
		).map(toFile);
	}

	// Videos ---------------------------------------------------------------------

	async getVideo(videoId: string): Promise<VideoRow | null> {
		const row = await this.get("SELECT * FROM host_legacy_watch_videos WHERE video_id = ?", videoId);
		return row ? toVideo(row) : null;
	}

	async putVideo(video: VideoRow): Promise<void> {
		validatePath(video.relPath);
		await this.run(
			`INSERT INTO host_legacy_watch_videos (video_id, workspace_id, rel_path, kind, folder, stack, number, generation, variant,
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
			video.uploaded,
			video.retired,
			video.createdAt,
		);
	}

	async deleteVideo(videoId: string): Promise<void> {
		await this.run(
			"WITH removed AS (DELETE FROM host_legacy_watch_videos WHERE video_id=? RETURNING video_id) UPDATE host_legacy_watch_files SET video_id=NULL WHERE video_id IN (SELECT video_id FROM removed)",
			videoId,
		);
	}

	/** Every video of one stack (retired ones included), oldest first. */
	async stackVideos(workspaceId: string, folder: string, stack: string): Promise<VideoRow[]> {
		return (
			await this.all(
				"SELECT * FROM host_legacy_watch_videos WHERE workspace_id = ? AND folder = ? AND stack = ? ORDER BY created_at, video_id",
				workspaceId,
				folder,
				stack,
			)
		).map(toVideo);
	}

	async countVideos(workspaceId: string): Promise<number> {
		const row = await this.get(
			`SELECT count(*) AS n FROM host_legacy_watch_files WHERE workspace_id = ? AND video_id IS NOT NULL AND missing = false`,
			workspaceId,
		);
		return Number(row?.n ?? 0);
	}

	async countMissing(workspaceId: string): Promise<number> {
		const row = await this.get(
			"SELECT count(*) AS n FROM host_legacy_watch_files WHERE workspace_id = ? AND video_id IS NOT NULL AND missing = true",
			workspaceId,
		);
		return Number(row?.n ?? 0);
	}
}
