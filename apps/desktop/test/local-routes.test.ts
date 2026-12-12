import { describe, expect, it } from "vitest";
import {
	type Caller,
	createLocalRoutes,
	type LocalRoutesDeps,
	type LocalVideo,
} from "../src/host/local-routes.ts";
import { handleMcp, LOCAL_TOOLS } from "../src/host/mcp-proxy.ts";
import type { PresenterEvent } from "../src/shared/bridge.ts";

const video: LocalVideo = {
	videoId: "vid_1",
	workspaceId: "ws_1",
	relPath: "output/final_1.mp4",
	absPath: "/p/output/final_1.mp4",
	kind: "cut",
	stack: "final",
	version: 1,
	variant: null,
	sizeBytes: 10,
	mtimeMs: 0,
	missing: false,
};

function deps() {
	const presented: PresenterEvent[] = [];
	const api: Caller["api"] = async (_m, path) => {
		if (path === "/videos/vid_1" || path === "/videos/vid_2")
			return { status: 200, data: { video: { id: path.slice(8) } } as never };
		if (path === "/comments/cmt_1") return { status: 200, data: { comment: { videoId: "vid_2" } } as never };
		return { status: 404, data: {} as never };
	};
	const d: LocalRoutesDeps = {
		callerFor: (t) => (t === "agent" ? { token: t, window: false, api } : null),
		workspaces: () => [],
		lookupVideo: (id) => (id === "vid_1" ? video : null),
		lookupPath: (p) => (p === video.absPath ? video : null),
		openWorkspace: async () => {
			throw new Error("unused");
		},
		closeWorkspace: async () => undefined,
		present: async (event) => {
			presented.push(event);
			return { delivered: true, listeners: 1 };
		},
		playback: async () => null,
		status: () => ({ ok: true }),
	};
	return { d, presented };
}

const req = (path: string, init: RequestInit & { token?: string } = {}) =>
	new Request(`http://127.0.0.1:1${path}`, {
		...init,
		headers: {
			"content-type": "application/json",
			...(init.token !== "" ? { authorization: `Bearer ${init.token ?? "agent"}` } : {}),
		},
	});

describe("/api/local routes", () => {
	it("needs a local token", async () => {
		const { d } = deps();
		const app = createLocalRoutes(d);
		expect((await app.fetch(req("/api/local/workspaces", { token: "" }))).status).toBe(401);
		expect((await app.fetch(req("/api/local/workspaces", { token: "knm_cloud" }))).status).toBe(401);
		expect((await app.fetch(req("/api/local/workspaces"))).status).toBe(200);
	});

	it("presents by id or path and validates its input", async () => {
		const { d, presented } = deps();
		const app = createLocalRoutes(d);
		const post = (body: unknown) =>
			app.fetch(req("/api/local/present", { method: "POST", body: JSON.stringify(body) }));
		const ok = await post({ videoId: "vid_1", t: 12.5, compareWith: "vid_2" });
		expect(ok.status).toBe(200);
		expect(await ok.json()).toMatchObject({
			delivered: true,
			event: { videoId: "vid_1", t: 12.5, compareWith: "vid_2", workspaceId: "ws_1" },
		});
		expect((await post({ path: "/p/output/final_1.mp4", range: { start: 2, end: 4 } })).status).toBe(200);
		expect(presented[1]).toMatchObject({ videoId: "vid_1", t: 2, range: { start: 2, end: 4 } });
		expect((await post({})).status).toBe(400);
		expect((await post({ videoId: "vid_1", t: -1 })).status).toBe(400);
		expect((await post({ videoId: "vid_1", range: { start: 5, end: 1 } })).status).toBe(400);
		expect((await post({ videoId: "vid_9" })).status).toBe(404);
		expect((await post({ path: "/elsewhere.mp4" })).status).toBe(404);
		expect((await post({ videoId: "vid_1", showCommentId: "cmt_1" })).status).toBe(400);
		const err = await (await post({})).json();
		expect(err.error).toMatchObject({ code: "invalid_body" });
	});
});

describe("MCP proxy", () => {
	const upstream = async (request: Request) => {
		const body = (await request.json()) as { id: number; method: string };
		const result =
			body.method === "tools/list"
				? { tools: [{ name: "list_videos" }] }
				: body.method === "initialize"
					? { instructions: "Kinema." }
					: { content: [] };
		return new Response(
			`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result })}\n\n`,
			{
				headers: { "content-type": "text/event-stream" },
			},
		);
	};
	const call = (body: unknown, token = "agent") =>
		new Request("http://127.0.0.1:1/mcp", {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
			},
			body: JSON.stringify(body),
		});

	it("appends the local tools to the Worker's list (SSE) and to its instructions", async () => {
		const { d } = deps();
		const list = await handleMcp(call({ jsonrpc: "2.0", id: 1, method: "tools/list" }), {
			deps: d,
			forward: upstream,
		});
		const text = await list.text();
		const names = JSON.parse(text.split("data: ")[1] ?? "").result.tools.map((t: { name: string }) => t.name);
		expect(names).toEqual(["list_videos", ...LOCAL_TOOLS.map((t) => t.name)]);
		const init = await handleMcp(call({ jsonrpc: "2.0", id: 2, method: "initialize" }), {
			deps: d,
			forward: upstream,
		});
		expect(await init.text()).toContain("Kinema Desktop (local mode)");
	});

	it("answers local tool calls itself and refuses non-local tokens", async () => {
		const { d, presented } = deps();
		const res = await handleMcp(
			call({
				jsonrpc: "2.0",
				id: 3,
				method: "tools/call",
				params: { name: "local_present", arguments: { videoId: "vid_1", t: 1 } },
			}),
			{ deps: d, forward: () => Promise.reject(new Error("must not forward")) },
		);
		expect((await res.json()).result.structuredContent).toMatchObject({
			delivered: true,
			event: { videoId: "vid_1" },
		});
		expect(presented).toHaveLength(1);
		const bad = await handleMcp(
			call(
				{ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "local_present", arguments: {} } },
				"knm_cloud",
			),
			{ deps: d, forward: upstream },
		);
		expect(bad.status).toBe(401);
		const invalid = await handleMcp(
			call({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "local_present", arguments: {} } }),
			{ deps: d, forward: upstream },
		);
		expect((await invalid.json()).result.isError).toBe(true);
	});
});
