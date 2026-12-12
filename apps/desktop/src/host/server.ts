// node:http <-> fetch adapter for the local host, plus WebSocket upgrades into
// the in-process Durable Objects. Bound to 127.0.0.1 only; the Host header must
// name this server (no DNS rebinding).
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { Readable } from "node:stream";
import { WebSocketServer } from "ws";
import { type LocalClientSocket, upgradeScope } from "./durable-objects.ts";

export type FetchHandler = (request: Request) => Promise<Response>;

/** Hop-by-hop and spoofable headers never passed to the Worker. */
const DROP_REQUEST_HEADERS = new Set([
	"cf-connecting-ip",
	"cf-ray",
	"x-forwarded-for",
	"connection",
	"keep-alive",
]);

export function toRequest(req: IncomingMessage, origin: string): Request {
	const headers = new Headers();
	for (const [name, value] of Object.entries(req.headers)) {
		if (value === undefined || DROP_REQUEST_HEADERS.has(name)) continue;
		if (Array.isArray(value)) for (const v of value) headers.append(name, v);
		else headers.set(name, value);
	}
	// The Worker reads the caller's IP from Cloudflare's header (audit log, key IP allowlists).
	headers.set("cf-connecting-ip", req.socket.remoteAddress?.replace(/^::ffff:/, "") ?? "127.0.0.1");
	const method = req.method ?? "GET";
	const hasBody = method !== "GET" && method !== "HEAD";
	return new Request(`${origin}${req.url ?? "/"}`, {
		method,
		headers,
		body: hasBody ? (Readable.toWeb(req) as ReadableStream) : undefined,
		// @ts-expect-error Node's fetch needs duplex for streaming request bodies.
		duplex: hasBody ? "half" : undefined,
	});
}

export async function writeResponse(res: ServerResponse, response: Response): Promise<void> {
	const headers: Record<string, string | string[]> = {};
	response.headers.forEach((value, key) => {
		if (key !== "set-cookie") headers[key] = value;
	});
	const cookies = response.headers.getSetCookie();
	if (cookies.length) headers["set-cookie"] = cookies;
	res.writeHead(response.status, response.statusText || undefined, headers);
	if (!response.body) {
		res.end();
		return;
	}
	// Streams (SSE on /api/events/stream, multi-GB ranges); stops when the client goes away.
	const body = Readable.fromWeb(response.body as never);
	res.on("close", () => body.destroy());
	body.on("error", () => res.destroy());
	body.pipe(res);
}

export type LocalServer = {
	server: Server;
	port: number;
	origin: string;
	close(): Promise<void>;
};

export type LocalServerOptions = {
	port: number;
	handle: FetchHandler;
	onError(error: unknown): void;
};

/** Starts listening first (the env needs the port); the handler is set once the host is built. */
export async function startLocalServer(opts: LocalServerOptions): Promise<LocalServer> {
	let origin = "";
	const allowedHosts = new Set<string>();
	const hostAllowed = (req: IncomingMessage) => allowedHosts.has((req.headers.host ?? "").toLowerCase());

	const server = createServer(async (req, res) => {
		if (!hostAllowed(req)) {
			res.writeHead(421, { "content-type": "text/plain" });
			res.end("Misdirected request");
			return;
		}
		try {
			await writeResponse(res, await opts.handle(toRequest(req, origin)));
		} catch (error) {
			opts.onError(error);
			if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { code: "internal", message: "Local host error." } }));
		}
	});
	server.requestTimeout = 0; // SSE and long range reads hold connections open
	server.headersTimeout = 60_000;

	// WebSockets: the real route runs first (auth, scopes, origin checks); a
	// Durable Object that accepts hands back a client socket, and `ws` takes over.
	const wss = new WebSocketServer({ noServer: true });
	server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
		if (!hostAllowed(req)) {
			socket.end("HTTP/1.1 421 Misdirected Request\r\nConnection: close\r\n\r\n");
			return;
		}
		const scope: { socket: LocalClientSocket | null } = { socket: null };
		void upgradeScope
			.run(scope, () => opts.handle(toRequest(req, origin)))
			.then((response) => {
				const client = scope.socket;
				if (!client || (response.status !== 200 && response.status !== 101)) {
					socket.end(
						`HTTP/1.1 ${response.status} ${response.statusText || "Rejected"}\r\nConnection: close\r\n\r\n`,
					);
					return;
				}
				wss.handleUpgrade(req, socket, head, (ws) => {
					client.attach(ws);
					ws.on("message", (data, isBinary) => {
						if (!isBinary) {
							void client.server.receive(String(data));
							return;
						}
						const buf = Array.isArray(data)
							? Buffer.concat(data)
							: Buffer.isBuffer(data)
								? data
								: Buffer.from(data);
						void client.server.receive(
							buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer,
						);
					});
					ws.on("close", (code, reason) => void client.server.closed(code, String(reason), true));
					ws.on("error", () => void client.server.closed(1006, "error", false));
				});
			})
			.catch((error) => {
				opts.onError(error);
				socket.destroy();
			});
	});

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(opts.port, "127.0.0.1", () => resolve());
	});
	const port = (server.address() as { port: number }).port;
	origin = `http://127.0.0.1:${port}`;
	allowedHosts.add(`127.0.0.1:${port}`);
	allowedHosts.add(`localhost:${port}`);
	return {
		server,
		port,
		origin,
		close: () =>
			new Promise<void>((resolve) => {
				for (const ws of wss.clients) ws.terminate();
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

// ---------------------------------------------------------------------------
// Outgoing fetch: the Worker's calls to Mux and to the R2 S3 endpoint are
// answered in process; everything else goes out as usual.

export type FetchRoute = {
	matches(url: URL): boolean;
	handle(request: Request, url: URL): Promise<Response>;
};

export function installFetchInterceptor(routes: readonly FetchRoute[]): () => void {
	const realFetch = globalThis.fetch;
	const intercepted: typeof fetch = async (input, init) => {
		const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		const url = URL.parse(raw);
		const route = url ? routes.find((r) => r.matches(url)) : undefined;
		if (!route || !url) return await realFetch(input, init);
		const request =
			input instanceof Request && init === undefined
				? input
				: new Request(input, init?.body ? ({ ...init, duplex: "half" } as RequestInit) : init);
		return await route.handle(request, url);
	};
	globalThis.fetch = intercepted;
	return () => {
		globalThis.fetch = realFetch;
	};
}

// ---------------------------------------------------------------------------
// Mux URLs in responses. The Worker hands out https://image.mux.com and
// https://stream.mux.com URLs (frames, storyboards, text tracks); locally they
// point at the emulator under this host, or kinema-local://mux for the window.

const MUX_HOSTS: [string, string][] = [
	["https://image.mux.com/", "/image/"],
	["https://stream.mux.com/", "/stream/"],
];

export function rewriteMuxUrls(text: string, muxBase: string): string {
	let out = text;
	for (const [from, to] of MUX_HOSTS) out = out.split(from).join(`${muxBase}${to}`);
	return out;
}

const REWRITE_TYPES = /^(application\/(json|x-ndjson)|text\/(plain|markdown|vtt|event-stream))/i;
const MAX_REWRITE_BYTES = 8 * 1024 * 1024;

/** Rewrites Mux URLs in a text response; streams (SSE) are rewritten chunk by chunk. */
export async function rewriteResponse(response: Response, muxBase: string): Promise<Response> {
	const type = response.headers.get("content-type") ?? "";
	if (!response.body || !REWRITE_TYPES.test(type)) return response;
	const headers = new Headers(response.headers);
	headers.delete("content-length");
	headers.delete("etag");
	const init = { status: response.status, statusText: response.statusText, headers };
	if (/event-stream/i.test(type)) {
		const decoder = new TextDecoder();
		const encoder = new TextEncoder();
		let carry = "";
		const stream = response.body.pipeThrough(
			new TransformStream<Uint8Array, Uint8Array>({
				transform(chunk, controller) {
					// Rewrite whole lines only, so a URL split across chunks is still found.
					const text = carry + decoder.decode(chunk, { stream: true });
					const cut = text.lastIndexOf("\n") + 1;
					carry = text.slice(cut);
					if (cut > 0) controller.enqueue(encoder.encode(rewriteMuxUrls(text.slice(0, cut), muxBase)));
				},
				flush(controller) {
					const rest = carry + decoder.decode();
					if (rest) controller.enqueue(encoder.encode(rewriteMuxUrls(rest, muxBase)));
				},
			}),
		);
		return new Response(stream, init);
	}
	const length = Number(response.headers.get("content-length") ?? 0);
	if (length > MAX_REWRITE_BYTES) return response;
	return new Response(rewriteMuxUrls(await response.text(), muxBase), init);
}
