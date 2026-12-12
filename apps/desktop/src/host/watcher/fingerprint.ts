// Sampled content fingerprint: SHA-256
// over the size, the first 4 MiB, 16 evenly spaced 256 KiB blocks and the last
// 4 MiB, as 24 hex characters. 13 ms to 0.35 s even for an 88 GB file, and it
// tells a real re-render from a `touch` (which changes only the mtime).
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";

const EDGE_BYTES = 4 << 20;
const SAMPLE_BYTES = 256 << 10;
const SAMPLES = 16;

export async function fingerprintFile(path: string): Promise<{ fingerprint: string; size: number }> {
	const handle = await open(path, "r");
	try {
		const { size } = await handle.stat();
		const hash = createHash("sha256").update(String(size));
		const read = async (offset: number, length: number) => {
			const buffer = Buffer.alloc(Math.max(0, Math.min(length, size - offset)));
			let filled = 0;
			while (filled < buffer.length) {
				const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, offset + filled);
				if (bytesRead === 0) break;
				filled += bytesRead;
			}
			hash.update(buffer.subarray(0, filled));
		};
		await read(0, EDGE_BYTES);
		for (let i = 1; i <= SAMPLES; i++) await read(Math.floor((size * i) / (SAMPLES + 1)), SAMPLE_BYTES);
		await read(Math.max(0, size - EDGE_BYTES), EDGE_BYTES);
		return { fingerprint: hash.digest("hex").slice(0, 24), size };
	} finally {
		await handle.close();
	}
}
