// Byte ranges for everything the desktop app serves from disk: the Range
// header parser (RFC 9110) and a file stream over [start, end]. Used by the
// kinema-local:// scheme (main/local-scheme.ts), the Mux emulator's files
// (host/mux/stream.ts), the S3 endpoint (host/s3-emulator.ts) and the local
// R2 (host/r2-store.ts, through host/http-range.ts).
import { type FileHandle, open } from "node:fs/promises";

/** Inclusive byte positions. */
export type ByteRange = { start: number; end: number };

/**
 * A single `bytes=` range resolved against `size`: `a-b`, `a-` (open-ended)
 * or `-n` (the last n bytes), an end past the file clamped to it.
 * "unsatisfiable" (answer 416) when it starts at or past the end, or asks for
 * the last 0 bytes. null when there is no header, or one that isn't a single
 * well-formed range (several ranges, another unit, `b < a`): serve the whole
 * file, as RFC 9110 lets a server ignore a Range it doesn't take.
 */
export function parseByteRange(header: string | null, size: number): ByteRange | "unsatisfiable" | null {
	if (!header) return null;
	const match = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header);
	if (!match) return null;
	const [, from = "", to = ""] = match;
	if (from === "" && to === "") return null;
	if (from === "") {
		const suffix = Number(to);
		if (suffix === 0 || size === 0) return "unsatisfiable";
		return { start: Math.max(0, size - suffix), end: size - 1 };
	}
	const start = Number(from);
	const end = to === "" ? size - 1 : Number(to);
	if (to !== "" && end < start) return null;
	if (start >= size) return "unsatisfiable";
	return { start, end: Math.min(end, size - 1) };
}

/** The Content-Range of a 416. */
export function unsatisfiableContentRange(size: number): string {
	return `bytes */${size}`;
}

const READ_CHUNK = 1024 * 1024;

/**
 * `length` bytes of a file from `offset`, read 1 MiB at a time as the
 * consumer pulls. The file is opened on the first read, so an unread body
 * holds no descriptor; a file that ends early errors the stream.
 */
export function fileRangeStream(path: string, offset: number, length: number): ReadableStream<Uint8Array> {
	let handle: FileHandle | null = null;
	let position = offset;
	let remaining = length;
	const release = async () => {
		const current = handle;
		handle = null;
		await current?.close();
	};
	return new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				try {
					if (remaining <= 0) {
						await release();
						controller.close();
						return;
					}
					handle ??= await open(path, "r");
					const want = Math.min(READ_CHUNK, remaining);
					const buffer = Buffer.allocUnsafe(want);
					const { bytesRead } = await handle.read(buffer, 0, want, position);
					if (bytesRead === 0) throw new Error(`${path} ended ${remaining} bytes early.`);
					position += bytesRead;
					remaining -= bytesRead;
					controller.enqueue(bytesRead === want ? buffer : buffer.subarray(0, bytesRead));
					if (remaining <= 0) {
						await release();
						controller.close();
					}
				} catch (error) {
					await release().catch(() => undefined);
					controller.error(error);
				}
			},
			async cancel() {
				await release();
			},
		},
		{ highWaterMark: 0 },
	);
}
