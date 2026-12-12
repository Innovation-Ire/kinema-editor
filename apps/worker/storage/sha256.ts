// Incremental SHA-256 (FIPS 180-4) whose state can be saved and restored, so
// hashing an object too large for one queue invocation can stop at a block
// boundary and carry on in the next. Workers' crypto.DigestStream is native
// and much faster but can't be checkpointed; apps/worker/storage/checksum.ts uses
// it for objects that fit one invocation and this for the rest.

const K = new Uint32Array([
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
	0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
	0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
	0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
	0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
	0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
	0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
	0xc67178f2,
]);

const INITIAL = [
	0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];

/** A checkpoint: the eight state words, the bytes hashed so far and any bytes short of a block (hex). */
export type Sha256State = { h: number[]; length: number; pending: string };

export class Sha256 {
	private h: Uint32Array;
	private length: number;
	private buffer = new Uint8Array(64);
	private buffered = 0;
	private w = new Uint32Array(64);

	constructor(state?: Sha256State) {
		this.h = new Uint32Array(state?.h ?? INITIAL);
		this.length = state?.length ?? 0;
		if (state?.pending) {
			const bytes = hexToBytes(state.pending);
			this.buffer.set(bytes);
			this.buffered = bytes.length;
		}
	}

	update(data: Uint8Array): this {
		let offset = 0;
		this.length += data.length;
		if (this.buffered > 0) {
			const take = Math.min(64 - this.buffered, data.length);
			this.buffer.set(data.subarray(0, take), this.buffered);
			this.buffered += take;
			offset = take;
			if (this.buffered < 64) return this;
			this.block(this.buffer, 0);
			this.buffered = 0;
		}
		for (; offset + 64 <= data.length; offset += 64) this.block(data, offset);
		if (offset < data.length) {
			this.buffer.set(data.subarray(offset), 0);
			this.buffered = data.length - offset;
		}
		return this;
	}

	/** Where to resume: JSON-safe. */
	save(): Sha256State {
		return {
			h: Array.from(this.h),
			length: this.length,
			pending: bytesToHex(this.buffer.subarray(0, this.buffered)),
		};
	}

	/** Hex digest. The hasher can't be used afterwards. */
	digestHex(): string {
		const bitsHigh = Math.floor(this.length / 0x20000000);
		const bitsLow = (this.length << 3) >>> 0;
		const padLength = this.buffered < 56 ? 56 - this.buffered : 120 - this.buffered;
		const tail = new Uint8Array(padLength + 8);
		tail[0] = 0x80;
		const view = new DataView(tail.buffer);
		view.setUint32(padLength, bitsHigh);
		view.setUint32(padLength + 4, bitsLow);
		const length = this.length;
		this.update(tail);
		this.length = length;
		let out = "";
		for (const word of this.h) out += word.toString(16).padStart(8, "0");
		return out;
	}

	private block(data: Uint8Array, offset: number): void {
		const w = this.w;
		for (let i = 0; i < 16; i++) {
			const j = offset + i * 4;
			w[i] =
				((data[j] ?? 0) << 24) | ((data[j + 1] ?? 0) << 16) | ((data[j + 2] ?? 0) << 8) | (data[j + 3] ?? 0);
		}
		for (let i = 16; i < 64; i++) {
			const a = w[i - 15] ?? 0;
			const b = w[i - 2] ?? 0;
			const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
			const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
			w[i] = ((w[i - 16] ?? 0) + s0 + (w[i - 7] ?? 0) + s1) | 0;
		}
		const h = this.h;
		let a = h[0] ?? 0;
		let b = h[1] ?? 0;
		let c = h[2] ?? 0;
		let d = h[3] ?? 0;
		let e = h[4] ?? 0;
		let f = h[5] ?? 0;
		let g = h[6] ?? 0;
		let hh = h[7] ?? 0;
		for (let i = 0; i < 64; i++) {
			const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
			const ch = (e & f) ^ (~e & g);
			const t1 = (hh + S1 + ch + (K[i] ?? 0) + (w[i] ?? 0)) | 0;
			const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
			const maj = (a & b) ^ (a & c) ^ (b & c);
			const t2 = (S0 + maj) | 0;
			hh = g;
			g = f;
			f = e;
			e = (d + t1) | 0;
			d = c;
			c = b;
			b = a;
			a = (t1 + t2) | 0;
		}
		h[0] = (h[0] ?? 0) + a;
		h[1] = (h[1] ?? 0) + b;
		h[2] = (h[2] ?? 0) + c;
		h[3] = (h[3] ?? 0) + d;
		h[4] = (h[4] ?? 0) + e;
		h[5] = (h[5] ?? 0) + f;
		h[6] = (h[6] ?? 0) + g;
		h[7] = (h[7] ?? 0) + hh;
	}
}

export function bytesToHex(bytes: Uint8Array): string {
	let out = "";
	for (const b of bytes) out += b.toString(16).padStart(2, "0");
	return out;
}

function hexToBytes(hex: string): Uint8Array {
	const out = new Uint8Array(hex.length / 2);
	for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	return out;
}
