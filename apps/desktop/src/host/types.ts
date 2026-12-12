// Contracts between the local host's parts (src/host). The host runs the real
// apps/worker/app.ts in an Electron utilityProcess; these types are the seams
// between the binding shims, the Mux emulator, the workspace watcher and the
// host entry that wires them together.

/** External tools the host shells out to. Absolute paths; null when not installed. */
export type ToolPaths = {
	ffmpeg: string | null;
	ffprobe: string | null;
	/** openai-whisper's `whisper` CLI. */
	whisper: string | null;
};

// ---------------------------------------------------------------------------
// R2 store (src/host/r2-store.ts) and S3 emulator (src/host/s3-emulator.ts)

/** Where an object's bytes live: a blob the store owns, or a file it only references. */
export type ObjectLocation = {
	key: string;
	/** Absolute path of the bytes. */
	path: string;
	size: number;
	etag: string;
	/** True for a reference to a file in a workspace: never copied, never deleted by the store. */
	reference: boolean;
	contentType: string | null;
};

/** What linking a multipart upload to a file on disk needs (see R2Store.linkMultipart). */
export type LinkedFile = {
	path: string;
	sizeBytes: number;
	partSizeBytes: number;
};

// ---------------------------------------------------------------------------
// Mux emulator (src/host/mux/*)

/** How the desktop window plays a video: the file itself, or a local HLS review copy. */
export type LocalPlayback =
	| { mode: "direct"; path: string; mimeType: string }
	/** `dir` holds index.m3u8 (an fMP4 event playlist that grows) and its segments. */
	| { mode: "hls"; dir: string; playlist: string; mimeType: "application/vnd.apple.mpegurl" };

// ---------------------------------------------------------------------------
// Workspace watcher (src/host/watcher/*)

/** One opened workspace folder. `id` is stable for a folder (derived from its real path). */
export type Workspace = {
	id: string;
	root: string;
	name: string;
};

/** In-process call into the Worker's /api, authenticated as the local agent key. */
export type ApiCaller = <T = unknown>(
	method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
	/** Relative to /api, e.g. "/videos/abc". */
	path: string,
	body?: unknown,
) => Promise<{ status: number; data: T }>;
