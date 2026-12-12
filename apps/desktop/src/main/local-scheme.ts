// kinema-local:// in the persist:kinema session.
//   kinema-local://media/<token>[/<file>]  a file (or HLS directory child) behind a capability token
//   kinema-local://api/<path>              the local host's /api/<path>, as the window's key
//   kinema-local://mux/<image|stream>/...  the local Mux emulator (signed URLs, like image.mux.com)
// The api proxy needs the per-launch bridge nonce, which only the preload's
// isolated world knows; page scripts and other sites can't use the window key.
import { stat } from "node:fs/promises";
import { extname } from "node:path";
import { fileRangeStream, parseByteRange, unsatisfiableContentRange } from "../shared/byte-range.ts";
import { KINEMA_ORIGINS, LOCAL_SCHEME } from "./config.ts";
import type { MediaTokens } from "./media-tokens.ts";

export const SCHEME_PRIVILEGES = {
	scheme: LOCAL_SCHEME,
	privileges: {
		standard: true,
		secure: true,
		supportFetchAPI: true,
		corsEnabled: true,
		stream: true,
		bypassCSP: true,
	},
};

export const BRIDGE_HEADER = "x-kinema-bridge";

const MIME: Record<string, string> = {
	".mp4": "video/mp4",
	".m4v": "video/mp4",
	".mov": "video/quicktime",
	".webm": "video/webm",
	".mkv": "video/x-matroska",
	".m3u8": "application/vnd.apple.mpegurl",
	".m4s": "video/iso.segment",
	".ts": "video/mp2t",
	".mp4a": "audio/mp4",
	".m4a": "audio/mp4",
	".wav": "audio/wav",
	".mp3": "audio/mpeg",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".png": "image/png",
	".webp": "image/webp",
	".vtt": "text/vtt",
};

export function mimeFor(path: string): string {
	return MIME[extname(path).toLowerCase()] ?? "application/octet-stream";
}

function corsHeaders(request: Request): Record<string, string> {
	const origin = request.headers.get("origin");
	if (!origin || !KINEMA_ORIGINS.includes(origin)) return {};
	return {
		"access-control-allow-origin": origin,
		"access-control-allow-credentials": "true",
		"access-control-expose-headers":
			"content-length, content-range, accept-ranges, content-type, kinema-request-id",
		vary: "origin",
	};
}

/** Serves one file with Range support (players seek through multi-GB renders). */
export async function serveFile(request: Request, path: string): Promise<Response> {
	const info = await stat(path);
	const size = info.size;
	const headers: Record<string, string> = {
		"content-type": mimeFor(path),
		"accept-ranges": "bytes",
		"cache-control": "no-store",
		...corsHeaders(request),
	};
	const range = parseByteRange(request.headers.get("range"), size);
	if (range === "unsatisfiable") {
		return new Response(null, {
			status: 416,
			headers: { ...headers, "content-range": unsatisfiableContentRange(size) },
		});
	}
	const start = range?.start ?? 0;
	const end = range?.end ?? size - 1;
	const length = size === 0 ? 0 : end - start + 1;
	headers["content-length"] = String(length);
	if (range) headers["content-range"] = `bytes ${start}-${end}/${size}`;
	if (request.method === "HEAD" || length === 0) {
		return new Response(null, { status: range ? 206 : 200, headers });
	}
	return new Response(fileRangeStream(path, start, length), { status: range ? 206 : 200, headers });
}

export type LocalSchemeOptions = {
	tokens: MediaTokens;
	/** The running local host; waits while it starts, null if it doesn't come up in time. */
	host(): Promise<{ origin: string; windowToken: string } | null>;
	bridgeNonce: string;
	fetch?: typeof fetch;
};

const text = (status: number, body: string, request: Request) =>
	new Response(body, { status, headers: { "content-type": "text/plain", ...corsHeaders(request) } });

export function createLocalSchemeHandler(opts: LocalSchemeOptions): (request: Request) => Promise<Response> {
	const doFetch = opts.fetch ?? fetch;
	return async (request) => {
		let url: URL;
		try {
			url = new URL(request.url);
		} catch {
			return new Response("Bad URL", { status: 400 });
		}
		if (request.method === "OPTIONS") {
			const cors = corsHeaders(request);
			if (!cors["access-control-allow-origin"]) return new Response(null, { status: 403 });
			return new Response(null, {
				status: 204,
				headers: {
					...cors,
					"access-control-allow-methods": "GET, HEAD, POST, PATCH, PUT, DELETE",
					"access-control-allow-headers":
						request.headers.get("access-control-request-headers") ?? `content-type, ${BRIDGE_HEADER}`,
					"access-control-max-age": "600",
				},
			});
		}
		const segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);

		if (url.host === "media") {
			if (request.method !== "GET" && request.method !== "HEAD")
				return text(405, "Method not allowed", request);
			const [token, child, ...rest] = segments;
			if (!token || rest.length) return text(404, "Not found", request);
			const path = opts.tokens.resolve(token, child);
			if (!path) return text(404, "Not found", request);
			try {
				return await serveFile(request, path);
			} catch {
				return text(404, "Not found", request);
			}
		}

		if (url.host !== "api" && url.host !== "mux") return text(404, "Not found", request);
		if (url.host === "api" && request.headers.get(BRIDGE_HEADER) !== opts.bridgeNonce) {
			return text(403, "Use window.kinemaDesktop.localApi", request);
		}
		const host = await opts.host();
		if (!host) {
			return new Response(
				JSON.stringify({ error: { code: "unavailable", message: "The local host isn't running." } }),
				{
					status: 503,
					headers: { "content-type": "application/json", "retry-after": "1", ...corsHeaders(request) },
				},
			);
		}
		const { origin } = host;

		if (url.host === "api") {
			const token = host.windowToken;
			const headers = new Headers(request.headers);
			headers.delete(BRIDGE_HEADER);
			headers.delete("cookie");
			headers.delete("origin");
			headers.set("authorization", `Bearer ${token}`);
			const hasBody = request.method !== "GET" && request.method !== "HEAD";
			const upstream = await doFetch(`${origin}/api${url.pathname}${url.search}`, {
				method: request.method,
				headers,
				body: hasBody ? await request.arrayBuffer() : undefined,
				redirect: "manual",
			});
			const out = new Headers(upstream.headers);
			for (const [k, v] of Object.entries(corsHeaders(request))) out.set(k, v);
			return new Response(upstream.body, {
				status: upstream.status,
				statusText: upstream.statusText,
				headers: out,
			});
		}

		// mux: the emulator's images and streams.
		if (request.method !== "GET" && request.method !== "HEAD")
			return text(405, "Method not allowed", request);
		{
			const [kind] = segments;
			if (kind !== "image" && kind !== "stream") return text(404, "Not found", request);
			const headers = new Headers();
			const range = request.headers.get("range");
			if (range) headers.set("range", range);
			const upstream = await doFetch(`${origin}/_mux${url.pathname}${url.search}`, {
				method: request.method,
				headers,
				redirect: "manual",
			});
			const out = new Headers(upstream.headers);
			for (const [k, v] of Object.entries(corsHeaders(request))) out.set(k, v);
			// The emulator redirects direct-play streams to a file URL on the host; keep it in the scheme.
			const location = out.get("location");
			if (location?.startsWith(`${origin}/_mux/`)) {
				out.set("location", `${LOCAL_SCHEME}://mux/${location.slice(`${origin}/_mux/`.length)}`);
			}
			// Playlists and storyboard VTTs name the emulator's URLs on the host; keep them in the scheme.
			const type = out.get("content-type") ?? "";
			if (/mpegurl|text\/vtt/i.test(type) && upstream.body) {
				const body = (await upstream.text()).split(`${origin}/_mux/`).join(`${LOCAL_SCHEME}://mux/`);
				out.delete("content-length");
				return new Response(body, { status: upstream.status, statusText: upstream.statusText, headers: out });
			}
			return new Response(upstream.body, {
				status: upstream.status,
				statusText: upstream.statusText,
				headers: out,
			});
		}
	};
}
