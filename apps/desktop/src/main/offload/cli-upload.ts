// Uploads go through the user's `kinema` CLI, the same way Publish does
// (publish.ts): the CLI's upload pipeline (apps/cli/lib/upload.ts: streaming
// SHA-256, 8 to 32 MiB parts, 8 in flight, a state file per source in
// ~/.kinema/uploads so a rerun resumes the server-side multipart upload, the
// Sony M01.XML camera metadata, the review copy) runs on Bun APIs and can't
// be imported into Electron. Its API key stays in the Keychain.
import { basename } from "node:path";
import { parseCliJson, runCli } from "../publish.ts";
import { findBinary } from "../tools.ts";

export type UploadRequest = {
	/** The verified copy (never the card). */
	path: string;
	folderId: string;
	/** The cloud API, e.g. https://kinema-api.example.com. */
	server: string;
};

export type UploadProgress = { stage: "proxy" | "source"; fraction: number | null };

export type UploadOutcome = { videoId: string };

/** Why an upload stopped: `blocked` needs the user (no CLI, not signed in); the rest may be retried. */
export class UploadFailure extends Error {
	constructor(
		message: string,
		readonly kind: "blocked" | "missing_file" | "retry",
	) {
		super(message);
		this.name = "UploadFailure";
	}
}

export type UploadRunner = (
	request: UploadRequest,
	onProgress: (progress: UploadProgress) => void,
	signal: AbortSignal,
) => Promise<UploadOutcome>;

/** sha256 → the cloud video that already holds a file with it; null when the server can't say. */
export type DedupeLookup = (server: string, sha256s: string[]) => Promise<Map<string, string> | null>;

const ID = /^\w[\w-]{0,127}$/;
const SHA256 = /^[0-9a-f]{64}$/;
/** SHA-256s per GET /files (the API's limit). */
const LOOKUP_BATCH = 50;

export function uploadArgs(request: UploadRequest): string[] {
	if (!ID.test(request.folderId)) throw new UploadFailure("folderId isn't an id", "blocked");
	// --project works with every CLI release (newer ones call it --folder and still accept it).
	return [
		"upload",
		request.path,
		"--kind",
		"raw",
		"--project",
		request.folderId,
		"--server",
		request.server,
		"--json",
	];
}

/** "proxy  C0001.MP4  making review copy  45.0%  ETA 1m" or "source C0001.MP4  12/700 parts  3.4%  …". */
export function parseProgressLine(line: string): UploadProgress | null {
	const m = /^(proxy|source)\s+\S.*?\s(\d{1,3}(?:\.\d+)?)%/.exec(line);
	if (!m) return null;
	return { stage: m[1] as UploadProgress["stage"], fraction: Math.min(1, Number(m[2]) / 100) };
}

/** The CLI's --json result: pretty-printed JSON on stdout (or its last line). */
function cliError(parsed: unknown, stderr: string, exitCode: number | null): UploadFailure {
	const err = (parsed as { error?: { message?: string; code?: string } } | null)?.error;
	const message = err?.message ?? (stderr.trim().split("\n").pop() || `kinema exited with ${exitCode}`);
	const code = err?.code ?? "";
	if (
		["not_signed_in", "invalid_api_key", "api_key_expired", "api_key_revoked", "unauthenticated"].includes(
			code,
		)
	) {
		return new UploadFailure(`${message} Run \`kinema login --key\` once.`, "blocked");
	}
	if (code === "insufficient_scope" || code === "forbidden") return new UploadFailure(message, "blocked");
	if (/not found|ENOENT|not a file/i.test(message) && /\//.test(message)) {
		return new UploadFailure(message, "missing_file");
	}
	return new UploadFailure(message, "retry");
}

export function createCliRunner(binary: () => string | null = () => findBinary("kinema", "KINEMA_CLI")): {
	upload: UploadRunner;
	lookup: DedupeLookup;
} {
	const need = () => {
		const bin = binary();
		if (!bin) {
			throw new UploadFailure(
				"The kinema CLI isn't installed. Install it, then run `kinema login --key` once.",
				"blocked",
			);
		}
		return bin;
	};
	return {
		async upload(request, onProgress, signal) {
			const bin = need();
			const result = await runCli(
				bin,
				uploadArgs(request),
				(line) => {
					const progress = parseProgressLine(line);
					if (progress) onProgress(progress);
				},
				signal,
			).catch((error: unknown) => {
				if (signal.aborted) throw new UploadFailure("paused", "retry");
				throw error;
			});
			const parsed = parseCliJson(result.stdout);
			if (result.code !== 0) throw cliError(parsed, result.stderr, result.code);
			const upload = (parsed as { uploads?: { videoId?: string | null; done?: boolean }[] } | null)
				?.uploads?.[0];
			if (!upload?.videoId || !upload.done) {
				throw new UploadFailure(`The upload of ${basename(request.path)} didn't finish.`, "retry");
			}
			return { videoId: upload.videoId };
		},
		/**
		 * GET /api/files?sha256=…&role=source (the API's files.lookup): the
		 * source files the caller can see with those hashes, 50 hashes per
		 * call, every page. Only a ready file counts: an upload that never
		 * finished holds no bytes. Any answer without `data` (an older server,
		 * an error) means "can't say", and every clip uploads.
		 */
		async lookup(server, sha256s) {
			const hashes = [...new Set(sha256s.map((s) => s.toLowerCase()))].filter((s) => SHA256.test(s));
			if (hashes.length === 0) return new Map();
			const bin = need();
			const found = new Map<string, string>();
			for (let i = 0; i < hashes.length; i += LOOKUP_BATCH) {
				const batch = hashes.slice(i, i + LOOKUP_BATCH);
				let cursor: string | null = null;
				do {
					const page = `/files?role=source&sha256=${batch.join(",")}&limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
					const result = await runCli(bin, ["api", "GET", page, "--server", server, "--json"]).catch(
						() => null,
					);
					const parsed = (result?.code === 0 ? parseCliJson(result.stdout) : null) as {
						data?: { sha256?: string; videoId?: string; status?: string }[];
						nextCursor?: string | null;
					} | null;
					if (!Array.isArray(parsed?.data)) return null;
					for (const row of parsed.data) {
						if (row.status === "ready" && row.sha256 && row.videoId && !found.has(row.sha256)) {
							found.set(row.sha256, row.videoId);
						}
					}
					cursor =
						typeof parsed.nextCursor === "string" && parsed.nextCursor !== cursor ? parsed.nextCursor : null;
				} while (cursor);
			}
			return found;
		},
	};
}
