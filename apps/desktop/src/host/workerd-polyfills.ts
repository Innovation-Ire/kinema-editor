// Workers-runtime globals the Worker code uses that Node 24 lacks. Installed
// once, before apps/worker/ modules are evaluated (src/host/host.ts imports this
// first). Each one is the smallest faithful stand-in for what the Worker calls.
import { createHash, timingSafeEqual } from "node:crypto";

type Bytes = ArrayBufferView | ArrayBuffer;
const view = (x: Bytes) =>
	x instanceof ArrayBuffer ? new Uint8Array(x) : new Uint8Array(x.buffer, x.byteOffset, x.byteLength);

/** workerd's non-standard crypto.subtle.timingSafeEqual (apps/worker/api/key-secret.ts). */
function installTimingSafeEqual(): void {
	const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: Bytes, b: Bytes) => boolean };
	if (typeof subtle.timingSafeEqual === "function") return;
	subtle.timingSafeEqual = (a, b) => {
		const x = view(a);
		const y = view(b);
		if (x.byteLength !== y.byteLength) throw new TypeError("Input buffers must have the same byte length");
		return timingSafeEqual(x, y);
	};
}

/**
 * FixedLengthStream: an identity TransformStream that errors when the bytes
 * written are not exactly `length` (apps/worker/api/files.ts, apps/worker/api/imports.ts).
 * `expectedLength` lets the R2 shim know the size up front, as R2 does.
 */
export class FixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
	readonly expectedLength: number;
	constructor(length: number | bigint) {
		const expected = Number(length);
		let seen = 0;
		super({
			transform(chunk, controller) {
				const bytes = typeof chunk === "string" ? new TextEncoder().encode(chunk) : view(chunk);
				seen += bytes.byteLength;
				if (seen > expected) {
					controller.error(new TypeError(`FixedLengthStream: more than ${expected} bytes written`));
					return;
				}
				controller.enqueue(bytes);
			},
			flush(controller) {
				if (seen !== expected) {
					controller.error(new TypeError(`FixedLengthStream: ${seen} of ${expected} bytes written`));
				}
			},
		});
		this.expectedLength = expected;
	}
}

/** crypto.DigestStream (apps/worker/api/imports.ts): a WritableStream with a `digest` promise. */
class DigestStream extends WritableStream<Bytes> {
	readonly digest: Promise<ArrayBuffer>;
	constructor(algorithm: string | { name: string }) {
		const name = (typeof algorithm === "string" ? algorithm : algorithm.name).toUpperCase();
		const node = {
			"SHA-1": "sha1",
			"SHA-256": "sha256",
			"SHA-384": "sha384",
			"SHA-512": "sha512",
			MD5: "md5",
		}[name];
		if (!node) throw new TypeError(`DigestStream: unsupported algorithm ${name}`);
		const hash = createHash(node);
		let resolve!: (value: ArrayBuffer) => void;
		let reject!: (error: unknown) => void;
		const digest = new Promise<ArrayBuffer>((res, rej) => {
			resolve = res;
			reject = rej;
		});
		super({
			write(chunk) {
				hash.update(view(chunk));
			},
			close() {
				const out = hash.digest();
				resolve(out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength) as ArrayBuffer);
			},
			abort(reason) {
				reject(reason);
			},
		});
		digest.catch(() => undefined);
		this.digest = digest;
	}
}

/** WebSocketRequestResponsePair: the DO auto-response rule (apps/worker/rooms/*). */
export class WebSocketRequestResponsePair {
	constructor(
		readonly request: string,
		readonly response: string,
	) {}
}

/**
 * `new Response(null, { status: 101, webSocket })` is how a Durable Object
 * hands back an accepted socket. Node's Response rejects status 101, so the
 * global is wrapped: a 101 with a `webSocket` becomes a 200 carrying the
 * socket and `upgradeStatus` 101; everything else is Node's own Response.
 */
function installUpgradeResponse(): void {
	const NodeResponse = globalThis.Response;
	if ((NodeResponse as { kinemaUpgradeAware?: boolean }).kinemaUpgradeAware) return;
	class UpgradeAwareResponse extends NodeResponse {
		static kinemaUpgradeAware = true;
		readonly webSocket: unknown = null;
		readonly upgradeStatus: number | null = null;
		constructor(
			body?: BodyInit | null,
			init?: ResponseInit & { webSocket?: unknown; upgradeStatus?: number | null },
		) {
			// `new Response(body, upgradeResponse)` (Hono copying a response to set a
			// header) keeps the socket, as workerd does.
			if (init?.status === 101 || (init?.upgradeStatus === 101 && init.webSocket)) {
				super(body, { status: 200, statusText: init.statusText, headers: init.headers });
				this.webSocket = init.webSocket ?? null;
				this.upgradeStatus = 101;
				return;
			}
			super(body, init);
		}
	}
	globalThis.Response = UpgradeAwareResponse as typeof Response;
}

/** workerd's WebSocket.READY_STATE_* statics (apps/worker/rooms/video-room.ts). */
function installReadyStateStatics(): void {
	const ws = globalThis.WebSocket as unknown as Record<string, number> | undefined;
	if (!ws) return;
	const statics = {
		READY_STATE_CONNECTING: 0,
		READY_STATE_OPEN: 1,
		READY_STATE_CLOSING: 2,
		READY_STATE_CLOSED: 3,
	};
	for (const [name, value] of Object.entries(statics)) {
		if (ws[name] === undefined) Object.defineProperty(ws, name, { value });
	}
}

export function installWorkerdPolyfills(): void {
	installTimingSafeEqual();
	installUpgradeResponse();
	installReadyStateStatics();
	const g = globalThis as Record<string, unknown>;
	g.FixedLengthStream ??= FixedLengthStream;
	g.WebSocketRequestResponsePair ??= WebSocketRequestResponsePair;
	const c = crypto as unknown as Record<string, unknown>;
	if (!c.DigestStream) Object.defineProperty(c, "DigestStream", { value: DigestStream });
}
