// Resumable download of a signed file URL (`kinema download`). Bytes go to
// `<path>.part` and the file is renamed into place once it is whole, so a
// partial file is never mistaken for a finished one. A rerun continues from
// the end of the .part file with a Range request; a signed URL that expired is
// fetched again.

import { existsSync, statSync } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { backoffMs } from "./api.ts";
import { warn } from "./format.ts";

export type DownloadProgress = { bytes: number; totalBytes: number | null };

export type DownloadOptions = {
	/** A fresh signed URL; called again when the old one is refused. */
	url: () => Promise<string>;
	path: string;
	onProgress?: (progress: DownloadProgress) => void;
	attempts?: number;
	sleep?: (ms: number) => Promise<void>;
};

export type DownloadResult = { path: string; bytes: number; resumedFromBytes: number };

export function partialPath(path: string): string {
	return `${path}.part`;
}

// Content-Range: `bytes <start>-<end>/<total>`, or `bytes` then `*/<total>` on a 416.
export function parseContentRange(
	value: string | null,
): { start: number | null; total: number | null } | null {
	const match = /^bytes\s+(?:(\d+)-\d+|\*)\/(\d+|\*)$/i.exec(value?.trim() ?? "");
	if (!match) return null;
	return {
		start: match[1] === undefined ? null : Number(match[1]),
		total: match[2] === "*" || match[2] === undefined ? null : Number(match[2]),
	};
}

export async function downloadResumable(opts: DownloadOptions): Promise<DownloadResult> {
	const part = partialPath(opts.path);
	const sleep = opts.sleep ?? Bun.sleep;
	const attempts = opts.attempts ?? 6;
	const resumedFromBytes = existsSync(part) ? statSync(part).size : 0;
	let url = await opts.url();
	for (let attempt = 1; ; attempt++) {
		let offset = existsSync(part) ? statSync(part).size : 0;
		try {
			const res = await fetch(url, { headers: offset > 0 ? { range: `bytes=${offset}-` } : {} });
			if (res.status === 416) {
				// Nothing past `offset`: the .part file is already whole, or longer than the file.
				const total = parseContentRange(res.headers.get("content-range"))?.total ?? null;
				if (total !== null && total === offset) break;
				await rm(part, { force: true });
				throw new Error(`the partial file is larger than the file on the server; starting over`);
			}
			if (res.status === 400 || res.status === 401 || res.status === 403) {
				// Most likely the signed URL expired.
				await res.body?.cancel();
				url = await opts.url();
				throw new Error(`HTTP ${res.status} from storage`);
			}
			if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} from storage`);
			let total: number | null;
			let mode: "a" | "w";
			if (res.status === 206) {
				const range = parseContentRange(res.headers.get("content-range"));
				if (range?.start !== offset) throw new Error(`storage answered a different range (${range?.start})`);
				total = range.total;
				mode = "a";
			} else {
				// 200: the server ignored the Range header; take the whole file from the start.
				const length = res.headers.get("content-length");
				total = length === null ? null : Number(length);
				offset = 0;
				mode = "w";
			}
			const file = await open(part, mode);
			let bytes = offset;
			try {
				for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
					await file.write(chunk);
					bytes += chunk.byteLength;
					opts.onProgress?.({ bytes, totalBytes: total });
				}
			} finally {
				await file.close();
			}
			if (total !== null && bytes !== total) throw new Error(`stream ended at ${bytes} of ${total} bytes`);
			break;
		} catch (error) {
			if (attempt >= attempts) {
				throw new Error(
					`download failed after ${attempt} attempts (${error instanceof Error ? error.message : error}); ` +
						"run the same command again to resume",
				);
			}
			const delay = backoffMs(attempt);
			warn(
				`download interrupted (${error instanceof Error ? error.message : error}); resuming in ${Math.ceil(delay / 1000)} s`,
			);
			await sleep(delay);
		}
	}
	const bytes = statSync(part).size;
	await rename(part, opts.path);
	return { path: opts.path, bytes, resumedFromBytes };
}
