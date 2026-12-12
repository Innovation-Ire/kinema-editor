import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BRIDGE_HEADER, createLocalSchemeHandler } from "../src/main/local-scheme.ts";
import { MediaTokens } from "../src/main/media-tokens.ts";

describe("kinema-local:// handler", () => {
	let dir: string;
	let tokens: MediaTokens;
	const calls: { url: string; headers: Headers }[] = [];
	const fakeFetch = (async (input: string, init?: RequestInit) => {
		calls.push({ url: String(input), headers: new Headers(init?.headers) });
		if (String(input).includes("/_mux/stream/")) {
			return new Response("#EXTM3U\nhttp://127.0.0.1:9/_mux/stream/p/hls/seg_00000.m4s?token=t\n", {
				headers: { "content-type": "application/vnd.apple.mpegurl" },
			});
		}
		return Response.json({ ok: true });
	}) as typeof fetch;
	const handler = () =>
		createLocalSchemeHandler({
			tokens,
			host: async () => ({ origin: "http://127.0.0.1:9", windowToken: "knm_window" }),
			bridgeNonce: "nonce-123",
			fetch: fakeFetch,
		});
	beforeEach(() => {
		dir = realpathSync(mkdtempSync(join(tmpdir(), "kinema-scheme-")));
		writeFileSync(join(dir, "final_1.mp4"), Buffer.from("0123456789"));
		tokens = new MediaTokens();
		tokens.addWorkspace("ws", dir);
		calls.length = 0;
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("streams token files with ranges, and 404s unknown tokens", async () => {
		const t = tokens.issue(join(dir, "final_1.mp4"));
		const h = handler();
		const full = await h(new Request(`kinema-local://media/${t}`));
		expect(full.status).toBe(200);
		expect(full.headers.get("content-type")).toBe("video/mp4");
		expect(await full.text()).toBe("0123456789");
		const part = await h(new Request(`kinema-local://media/${t}`, { headers: { range: "bytes=2-4" } }));
		expect(part.status).toBe(206);
		expect(part.headers.get("content-range")).toBe("bytes 2-4/10");
		expect(await part.text()).toBe("234");
		expect(
			(await h(new Request(`kinema-local://media/${t}`, { headers: { range: "bytes=10-" } }))).status,
		).toBe(416);
		expect((await h(new Request("kinema-local://media/forged"))).status).toBe(404);
		expect((await h(new Request(`kinema-local://media/${t}/x`))).status).toBe(404);
		expect((await h(new Request(`kinema-local://media/${t}`, { method: "POST", body: "x" }))).status).toBe(
			405,
		);
	});

	it("proxies the API only with the bridge nonce, injecting the window key", async () => {
		const h = handler();
		expect((await h(new Request("kinema-local://api/whoami"))).status).toBe(403);
		expect(
			(await h(new Request("kinema-local://api/whoami", { headers: { [BRIDGE_HEADER]: "wrong" } }))).status,
		).toBe(403);
		expect(calls).toHaveLength(0);
		const ok = await h(
			new Request("kinema-local://api/videos?folderId=f", {
				headers: {
					[BRIDGE_HEADER]: "nonce-123",
					cookie: "CF_Authorization=x",
					authorization: "Bearer forged",
				},
			}),
		);
		expect(ok.status).toBe(200);
		expect(calls[0]?.url).toBe("http://127.0.0.1:9/api/videos?folderId=f");
		expect(calls[0]?.headers.get("authorization")).toBe("Bearer knm_window");
		expect(calls[0]?.headers.get("cookie")).toBeNull();
		expect(calls[0]?.headers.get(BRIDGE_HEADER)).toBeNull();
	});

	it("answers CORS preflights for Kinema origins only", async () => {
		const h = handler();
		const pre = (origin: string) =>
			h(
				new Request("kinema-local://api/whoami", {
					method: "OPTIONS",
					headers: { origin, "access-control-request-headers": BRIDGE_HEADER },
				}),
			);
		const good = await pre("https://kinema.example.com");
		expect(good.status).toBe(204);
		expect(good.headers.get("access-control-allow-origin")).toBe("https://kinema.example.com");
		expect((await pre("https://evil.example")).status).toBe(403);
	});

	it("keeps Mux emulator playlists inside the scheme", async () => {
		const res = await handler()(new Request("kinema-local://mux/stream/p.m3u8?token=t"));
		expect(await res.text()).toContain("kinema-local://mux/stream/p/hls/seg_00000.m4s?token=t");
		expect((await handler()(new Request("kinema-local://mux/other/x"))).status).toBe(404);
		expect((await handler()(new Request("kinema-local://elsewhere/x"))).status).toBe(404);
	});
});
