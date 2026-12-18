import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Sha256 } from "#worker/storage/sha256.ts";
import { resumableSha256 } from "./fast-sha256.ts";

const bytes = (n: number, seed = 7) => new Uint8Array(n).map((_, i) => (i * seed + (i >> 8)) & 0xff);
const reference = (...chunks: Uint8Array[]) => {
	const h = createHash("sha256");
	for (const c of chunks) h.update(c);
	return h.digest("hex");
};

describe("resumableSha256", () => {
	test("matches node's sha256 across odd chunk sizes", async () => {
		const data = bytes(1_000_003);
		const hasher = await resumableSha256();
		for (let o = 0; o < data.length; o += 65_537) hasher.update(data.subarray(o, o + 65_537));
		expect(hasher.digestHex()).toBe(reference(data));
	});

	test("checkpoints are the portable format, in both directions", async () => {
		const a = bytes(5 * 64 + 37);
		const b = bytes(12_345, 13);
		const fast = (await resumableSha256()).update(a);
		const portable = new Sha256().update(a);
		expect(fast.save()).toEqual(portable.save());
		// fast checkpoint -> portable resume, and portable checkpoint -> fast resume
		expect(new Sha256(fast.save()).update(b).digestHex()).toBe(reference(a, b));
		expect((await resumableSha256(portable.save())).update(b).digestHex()).toBe(reference(a, b));
	});

	test("digest doesn't consume the state", async () => {
		const hasher = (await resumableSha256()).update(bytes(100));
		const first = hasher.digestHex();
		expect(hasher.digestHex()).toBe(first);
		hasher.update(bytes(10));
		expect(hasher.digestHex()).toBe(reference(bytes(100), bytes(10)));
	});

	test("digest preserves checkpoints across padding boundaries and resumed updates", async () => {
		for (const length of [0, 55, 56, 63, 64, 65, 127, 128]) {
			const data = bytes(length);
			const tail = bytes(137, 11);
			const hasher = (await resumableSha256()).update(data);
			const checkpoint = hasher.save();
			expect(hasher.digestHex()).toBe(reference(data));
			expect(hasher.digestHex()).toBe(reference(data));
			expect(hasher.save()).toEqual(checkpoint);
			expect((await resumableSha256(hasher.save())).update(tail).digestHex()).toBe(reference(data, tail));
			expect(hasher.update(tail).digestHex()).toBe(reference(data, tail));
		}
	});

	test("lengths past 4 GiB survive a checkpoint", async () => {
		// A state as if 4 GiB + 100 bytes were hashed, resumed by both hashers.
		const seed = new Sha256().update(bytes(64 * 3)).save();
		const big = { ...seed, length: 2 ** 32 + 64 * 3 };
		const tail = bytes(1000, 3);
		const fast = (await resumableSha256(big)).update(tail);
		const portable = new Sha256(big).update(tail);
		expect(fast.save()).toEqual(portable.save());
		expect(fast.digestHex()).toBe(portable.digestHex());
	});
});
