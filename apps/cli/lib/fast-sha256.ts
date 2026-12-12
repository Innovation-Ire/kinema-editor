// Resumable SHA-256 for uploads, backed by the system's native SHA-256 where
// that's possible. Uploads checkpoint the hash after every part (state.ts)
// so a resumed upload carries on without re-reading the file. Bun's
// CryptoHasher can't be checkpointed, and the portable apps/worker/storage/sha256.ts
// runs at about 190 MiB/s. On macOS, CommonCrypto's CC_SHA256_CTX is a plain
// struct — { count[2] (bytes, low/high), hash[8], wbuf[16] (pending bytes,
// raw) } — that maps exactly onto Sha256State, so this runs CommonCrypto at
// about 3 GiB/s and saves the same checkpoint format: state files stay
// interchangeable with the portable hasher and with older CLIs. Anywhere
// else, or if the library can't be loaded, it is the portable hasher.

import { bytesToHex, Sha256, type Sha256State } from "#worker/storage/sha256.ts";

export type ResumableSha256 = {
	update(data: Uint8Array): ResumableSha256;
	save(): Sha256State;
	digestHex(): string;
};

type CommonCrypto = {
	init(ctx: Uint8Array): void;
	update(ctx: Uint8Array, data: Uint8Array): void;
	final(md: Uint8Array, ctx: Uint8Array): void;
};

const CTX_BYTES = 104; // 2 count words + 8 hash words + 64 buffer bytes
const BUFFER_OFFSET = 40;
const MAX_UPDATE = 1 << 30; // CC_LONG is 32-bit; stay well under it

let commonCrypto: CommonCrypto | null | undefined;

async function loadCommonCrypto(): Promise<CommonCrypto | null> {
	if (process.platform !== "darwin" || process.env.KINEMA_PORTABLE_SHA256 === "1") return null;
	try {
		const { dlopen, FFIType, ptr } = await import("bun:ffi");
		const lib = dlopen("/usr/lib/system/libcommonCrypto.dylib", {
			CC_SHA256_Init: { args: [FFIType.ptr], returns: FFIType.i32 },
			CC_SHA256_Update: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
			CC_SHA256_Final: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
		});
		const { CC_SHA256_Init, CC_SHA256_Update, CC_SHA256_Final } = lib.symbols;
		const cc: CommonCrypto = {
			init: (ctx) => void CC_SHA256_Init(ptr(ctx)),
			update: (ctx, data) => {
				for (let offset = 0; offset < data.length; offset += MAX_UPDATE) {
					const slice = data.subarray(offset, offset + MAX_UPDATE);
					if (slice.length > 0) CC_SHA256_Update(ptr(ctx), ptr(slice), slice.length);
				}
			},
			final: (md, ctx) => void CC_SHA256_Final(ptr(md), ptr(ctx)),
		};
		// Refuse it unless it agrees with the portable hasher, layout included.
		const probe = new Uint8Array(200).map((_, i) => (i * 31) & 0xff);
		const native = new NativeSha256(cc).update(probe);
		const portable = new Sha256().update(probe);
		const ok =
			JSON.stringify(native.save()) === JSON.stringify(portable.save()) &&
			new NativeSha256(cc, portable.save()).update(probe).digestHex() ===
				new Sha256(portable.save()).update(probe).digestHex();
		return ok ? cc : null;
	} catch {
		return null;
	}
}

class NativeSha256 implements ResumableSha256 {
	private ctx = new Uint8Array(CTX_BYTES);
	private words = new Uint32Array(this.ctx.buffer);

	constructor(
		private cc: CommonCrypto,
		state?: Sha256State,
	) {
		cc.init(this.ctx);
		if (!state) return;
		const pending = state.pending ? hexToBytes(state.pending) : new Uint8Array(0);
		const counted = state.length - pending.length;
		this.words[0] = counted % 2 ** 32;
		this.words[1] = Math.floor(counted / 2 ** 32);
		this.words.set(state.h, 2);
		cc.update(this.ctx, pending);
	}

	update(data: Uint8Array): this {
		this.cc.update(this.ctx, data);
		return this;
	}

	save(): Sha256State {
		const length = this.words[0] + this.words[1] * 2 ** 32;
		const buffered = length % 64;
		return {
			h: Array.from(this.words.subarray(2, 10)),
			length,
			pending: bytesToHex(this.ctx.subarray(BUFFER_OFFSET, BUFFER_OFFSET + buffered)),
		};
	}

	digestHex(): string {
		const md = new Uint8Array(32);
		this.cc.final(md, this.ctx.slice());
		return bytesToHex(md);
	}
}

function hexToBytes(hex: string): Uint8Array {
	const out = new Uint8Array(hex.length / 2);
	for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	return out;
}

/** A resumable SHA-256, native where available; `state` continues a checkpoint. */
export async function resumableSha256(state?: Sha256State): Promise<ResumableSha256> {
	if (commonCrypto === undefined) commonCrypto = await loadCommonCrypto();
	return commonCrypto ? new NativeSha256(commonCrypto, state) : new Sha256(state);
}
