// Random secrets and SHA-256 helpers for invite links, the setup token,
// idempotency keys and checksums. (API keys are Better Auth's api-key plugin:
// apps/worker/api/key-store.ts.) A secret is 32 random bytes in base62; only its
// SHA-256 is stored.

const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
/** 62^43 > 2^256, so 43 characters hold 32 bytes. */
const SECRET_LENGTH = 43;

function base62(bytes: Uint8Array, length: number): string {
	let n = 0n;
	for (const byte of bytes) n = (n << 8n) | BigInt(byte);
	let out = "";
	for (let i = 0; i < length; i++) {
		out = ALPHABET[Number(n % 62n)] + out;
		n /= 62n;
	}
	return out;
}

export function newSecret(): string {
	return base62(crypto.getRandomValues(new Uint8Array(32)), SECRET_LENGTH);
}

export async function sha256(text: string): Promise<Uint8Array> {
	return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

export function toHex(bytes: Uint8Array): string {
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex: string): Uint8Array | null {
	if (!/^[0-9a-f]*$/i.test(hex) || hex.length % 2 !== 0) return null;
	const out = new Uint8Array(hex.length / 2);
	for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	return out;
}

export async function hashSecret(secret: string): Promise<string> {
	return toHex(await sha256(secret));
}

/** Constant-time comparison of SHA-256(secret) with a stored hex hash. */
export async function secretMatches(secret: string, storedHash: string | null): Promise<boolean> {
	const presented = await sha256(secret);
	const stored = storedHash ? fromHex(storedHash) : null;
	const comparable = stored && stored.length === presented.length ? stored : new Uint8Array(presented.length);
	const equal = crypto.subtle.timingSafeEqual(presented, comparable);
	return equal && comparable === stored;
}
