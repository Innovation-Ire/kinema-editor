// The MCP server at /mcp: bearer-key auth, scope-filtered tools/list, and
// tool calls that round-trip through the real /api routes in-process.
import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Scope } from "#shared/api.ts";
import type { Comment, ListResponse, Video } from "#shared/contract.ts";
import { getDb } from "../db/client.ts";
import { apiKeys } from "../db/schema/auth.ts";
import { videos } from "../db/schema.ts";
import { ADMIN, call, resetTables, seedApiKey, seedFolder, seedVideo, setup } from "./api-helpers.ts";

const HOST = "kinema-api.example.com";
const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

function randomBase62(length: number): string {
	return Array.from(crypto.getRandomValues(new Uint8Array(length)), (b) => ALPHABET[b % 62]).join("");
}

/** Issues a key for a user (Better Auth's api-key plugin). /mcp authenticates it in-process like /api does. */
async function insertKey(email: string, scopes: Scope[]): Promise<string> {
	return (await seedApiKey(email, { scopes, name: "mcp test" })).token;
}

type RpcResponse = { result?: Record<string, unknown>; error?: { code: number; message: string } };

/** One JSON-RPC request to /mcp (or `/mcp?tools=ops`); reads a JSON or SSE response. */
async function rpc(
	token: string | null,
	method: string,
	params: Record<string, unknown> = {},
	envOverrides?: Partial<Env>,
	path = "/mcp",
): Promise<RpcResponse> {
	const res = await call(path, {
		method: "POST",
		host: HOST,
		as: "",
		envOverrides,
		headers: {
			accept: "application/json, text/event-stream",
			"mcp-protocol-version": "2025-06-18",
			...(token ? { authorization: `Bearer ${token}` } : {}),
		},
		body: { jsonrpc: "2.0", id: 1, method, params },
	});
	const text = await res.text();
	if (res.status !== 200) throw new Error(`/mcp ${method}: ${res.status} ${text}`);
	if ((res.headers.get("content-type") ?? "").includes("text/event-stream")) {
		const data = text
			.split("\n")
			.filter((line) => line.startsWith("data:"))
			.map((line) => JSON.parse(line.slice(5)) as RpcResponse & { id?: number });
		const reply = data.find((message) => message.id === 1);
		if (!reply) throw new Error(`no reply in ${text}`);
		return reply;
	}
	return JSON.parse(text) as RpcResponse;
}

type ToolResult = {
	isError?: boolean;
	content: { type: string; text?: string }[];
	structuredContent?: Record<string, unknown>;
};

const OPS = "/mcp?tools=ops";

async function callTool(
	token: string,
	name: string,
	args: Record<string, unknown>,
	envOverrides?: Partial<Env>,
	path = "/mcp",
): Promise<ToolResult> {
	const reply = await rpc(token, "tools/call", { name, arguments: args }, envOverrides, path);
	if (reply.error) throw new Error(`${name}: ${reply.error.message}`);
	return reply.result as unknown as ToolResult;
}

/** A tool result's JSON: structuredContent when the tool has an output schema, else the text. */
function payload(result: ToolResult): Record<string, unknown> {
	return result.structuredContent ?? (JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>);
}

/** `api {op, args}` on the lean surface. */
function api(token: string, op: string, args: Record<string, unknown>, extra: Record<string, unknown> = {}) {
	return callTool(token, "api", { op, args, ...extra });
}

async function listTools(token: string, path = "/mcp"): Promise<{ name: string; description?: string }[]> {
	const reply = await rpc(token, "tools/list", {}, undefined, path);
	return (reply.result?.tools ?? []) as { name: string; description?: string }[];
}

async function toolNames(token: string, path = "/mcp"): Promise<string[]> {
	return (await listTools(token, path)).map((t) => t.name);
}

/** An RSA key in PEM, so the media routes can sign Mux frame tokens. */
async function muxSigningEnv(): Promise<Partial<Env>> {
	const pair = (await crypto.subtle.generateKey(
		{
			name: "RSASSA-PKCS1-v1_5",
			modulusLength: 2048,
			publicExponent: new Uint8Array([1, 0, 1]),
			hash: "SHA-256",
		},
		true,
		["sign", "verify"],
	)) as CryptoKeyPair;
	const pkcs8 = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
	let binary = "";
	for (const b of pkcs8) binary += String.fromCharCode(b);
	return {
		MUX_PRIVATE_KEY: `-----BEGIN PRIVATE KEY-----\n${btoa(binary)}\n-----END PRIVATE KEY-----\n`,
		MUX_SIGNING_KEY: "kid-mcp",
	};
}

afterEach(() => {
	vi.unstubAllGlobals();
});

let team: { id: string; name: string; slug: string };
let folderId: string;
let videoId: string;

beforeEach(async () => {
	await resetTables();
	await getDb(env).delete(apiKeys);
	({ team } = await setup());
	folderId = await seedFolder(team.id, "Launch");
	videoId = await seedVideo(folderId, { title: "Launch film", status: "uploading" });
});

describe("/mcp authentication", () => {
	it("refuses a request without a key, in the API's error format", async () => {
		const res = await call("/mcp", {
			method: "POST",
			host: HOST,
			as: "",
			headers: { accept: "application/json, text/event-stream" },
			body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
		});
		expect(res.status).toBe(401);
		expect(res.headers.get("www-authenticate")).toContain("Bearer");
		const body = (await res.json()) as { error: { code: string; requestId: string; hint: string } };
		expect(body.error.code).toBe("unauthenticated");
		expect(body.error.requestId).toBeTruthy();
	});

	it("refuses an unknown key through the API's own validation", async () => {
		const res = await call("/mcp", {
			method: "POST",
			host: HOST,
			as: "",
			headers: { authorization: `Bearer knm_${randomBase62(16)}_${randomBase62(43)}` },
			body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
		});
		expect(res.status).toBe(401);
	});

	it("serves a key with no scopes at all (whoami needs none)", async () => {
		const token = await insertKey(ADMIN, []);
		expect(await toolNames(token)).toEqual(["kinema_overview", "api", "api_schema"]);
		const names = await toolNames(token, OPS);
		expect(names).toEqual(expect.arrayContaining(["whoami_get", "kinema_overview", "batch_run"]));
		expect(names).not.toContain("videos_get");
	});
});

describe("/mcp tools", () => {
	it("lists only the tools the key's scopes allow", async () => {
		const reviewer = await insertKey(ADMIN, [
			"folders:read",
			"videos:read",
			"comments:read",
			"comments:write",
		]);
		// Lean (default): the composites plus api, whose description indexes only the allowed operations.
		const lean = await listTools(reviewer);
		expect(lean.map((t) => t.name)).toEqual(
			expect.arrayContaining(["kinema_overview", "review_summary", "find", "api", "api_schema"]),
		);
		expect(lean.map((t) => t.name)).not.toContain("upload_instructions");
		expect(lean.map((t) => t.name)).not.toContain("videos_get");
		const index = lean.find((t) => t.name === "api")?.description ?? "";
		expect(index).toContain("comments.create(videoId, text");
		expect(index).toContain("videos.get(videoId");
		for (const hidden of ["videos.delete(", "keys.create(", "files.put("])
			expect(index).not.toContain(hidden);

		const names = await toolNames(reviewer, OPS);
		expect(names).toEqual(
			expect.arrayContaining(["videos_get", "comments_create", "kinema_overview", "review_summary", "find"]),
		);
		for (const hidden of [
			"videos_delete",
			"keys_create",
			"upload_instructions",
			"rooms_video",
			"files_put",
		]) {
			expect(names).not.toContain(hidden);
		}

		const full = await insertKey(ADMIN, ["videos:read", "videos:delete", "uploads:write", "keys:manage"]);
		expect(await toolNames(full, OPS)).toEqual(
			expect.arrayContaining(["videos_delete", "keys_create", "upload_instructions", "files_import"]),
		);
		const fullLean = await listTools(full);
		expect(fullLean.map((t) => t.name)).toContain("upload_instructions");
		expect(fullLean.find((t) => t.name === "api")?.description).toContain("keys.create(");
	});

	it("keeps the lean tool list small", async () => {
		const every = await insertKey(ADMIN, [
			"team:read",
			"folders:read",
			"folders:write",
			"videos:read",
			"videos:write",
			"videos:delete",
			"comments:read",
			"comments:write",
			"media:read",
			"uploads:write",
			"keys:manage",
		]);
		const lean = JSON.stringify((await rpc(every, "tools/list")).result).length;
		const ops = JSON.stringify((await rpc(every, "tools/list", {}, undefined, OPS)).result).length;
		expect(lean).toBeLessThan(ops / 4);
	});

	it("api_schema returns an operation's input schema", async () => {
		const token = await insertKey(ADMIN, ["videos:read", "comments:write"]);
		const got = payload(await callTool(token, "api_schema", { ops: ["comments.create", "videos.delete"] }));
		const [create, del] = got.schemas as { op: string; args?: { properties: object }; error?: string }[];
		expect(create?.op).toBe("comments.create");
		expect(Object.keys(create?.args?.properties ?? {})).toEqual(expect.arrayContaining(["videoId", "text"]));
		expect(del?.error).toMatch(/not allowed/);

		// Compact by default: no header fields, the drawing listed by its field names; full: true expands it.
		const props = create?.args?.properties as Record<string, { description?: string; properties?: object }>;
		expect(props.idempotencyKey).toBeUndefined();
		expect(props.annotation?.properties).toBeUndefined();
		expect(props.annotation?.description).toMatch(/fields v, shapes.*full: true/);
		const full = payload(await callTool(token, "api_schema", { ops: ["comments.create"], full: true }));
		const fullProps = (full.schemas as { args: { properties: Record<string, object> } }[])[0]?.args
			.properties;
		expect(JSON.stringify(fullProps?.annotation)).toContain("shapes");
		expect(fullProps?.idempotencyKey).toBeDefined();
	});

	it("api's index shows small enums and, for upload keys, the one-request PUT", async () => {
		const token = await insertKey(ADMIN, ["videos:read", "comments:read", "uploads:write"]);
		const index = (await listTools(token)).find((t) => t.name === "api")?.description ?? "";
		expect(index).toContain("status?:open|resolved");
		expect(index).toContain("PUT https://kinema-api.example.com/api/videos/{videoId}/files/source");
		const reader = await insertKey(ADMIN, ["videos:read"]);
		expect((await listTools(reader)).find((t) => t.name === "api")?.description).not.toContain("PUT ");
	});

	it("advertises typed output schemas from the registry", async () => {
		const token = await insertKey(ADMIN, ["videos:read"]);
		const reply = await rpc(token, "tools/list", {}, undefined, OPS);
		const tools = (reply.result?.tools ?? []) as { name: string; outputSchema?: { properties?: object } }[];
		const get = tools.find((t) => t.name === "videos_get");
		expect(Object.keys(get?.outputSchema?.properties ?? {})).toEqual(["video"]);
	});

	it("round-trips a tool call through the real route", async () => {
		const token = await insertKey(ADMIN, ["videos:read", "comments:read", "comments:write"]);
		const got = await callTool(token, "videos_get", { videoId }, undefined, OPS);
		expect(got.isError).toBeFalsy();
		expect((got.structuredContent?.video as Video).title).toBe("Launch film");
		expect(JSON.parse(got.content[0]?.text ?? "{}").video.id).toBe(videoId);

		// The same through api, which returns the JSON as text only.
		const viaApi = await api(token, "videos.get", { videoId });
		expect(viaApi.isError).toBeFalsy();
		expect(viaApi.structuredContent).toBeUndefined();
		expect((payload(viaApi).video as Video).title).toBe("Launch film");
		// api leaves out null fields; the per-operation tool keeps them.
		expect((got.structuredContent?.video as Video).description).toBeNull();
		expect("description" in (payload(viaApi).video as Video)).toBe(false);

		const note = { videoId, text: "Logo too small", timestampSeconds: 12.5 };
		const posted = await api(token, "comments.create", note, { idempotencyKey: "mcp-test-1" });
		expect(posted.isError).toBeFalsy();
		const again = await api(token, "comments.create", note, { idempotencyKey: "mcp-test-1" });
		expect((payload(again).comment as Comment).id).toBe((payload(posted).comment as Comment).id);
		const listed = await api(token, "comments.list", { video: videoId });
		const comments = (payload(listed) as ListResponse<Comment>).data;
		expect(comments.map((c) => [c.text, c.timestampSeconds])).toEqual([["Logo too small", 12.5]]);
	});

	it("api refuses unknown or disallowed operations and bad args with a usable error", async () => {
		const token = await insertKey(ADMIN, ["videos:read"]);
		const unknown = await api(token, "videos.gte", { videoId });
		expect(unknown.isError).toBe(true);
		expect(unknown.content[0]?.text).toContain("videos.get");
		const denied = await api(token, "videos.delete", { videoId });
		expect(denied.isError).toBe(true);
		const bad = await api(token, "videos.get", {});
		expect(bad.isError).toBe(true);
		expect(bad.content[0]?.text).toMatch(/videoId.*api_schema/);
	});

	it("maps API errors to tool errors with status, code and hint", async () => {
		const token = await insertKey(ADMIN, ["videos:read", "videos:write"]);
		const missing = await api(token, "videos.get", { videoId: "nope" });
		expect(missing.isError).toBe(true);
		expect(missing.content[0]?.text).toMatch(/^404 not_found: .* Hint: /);

		const stale = await api(token, "videos.update", { videoId, title: "New" }, { ifMatch: '"1"' });
		expect(stale.isError).toBe(true);
		expect(stale.content[0]?.text).toMatch(/^412 precondition_failed: /);
	});

	it("answers kinema_overview and review_summary in one call each", async () => {
		const token = await insertKey(ADMIN, [
			"team:read",
			"folders:read",
			"videos:read",
			"comments:read",
			"comments:write",
		]);
		const overview = await callTool(token, "kinema_overview", {});
		expect(overview.isError).toBeFalsy();
		expect((payload(overview).team as { id: string }).id).toBe(team.id);
		expect((payload(overview).folders as { name: string }[]).map((f) => f.name)).toEqual(["Launch"]);
		expect((payload(overview).recentVideos as { id: string }[]).map((v) => v.id)).toEqual([videoId]);

		await api(token, "comments.create", { videoId, text: "Cut earlier", timestampSeconds: 3 });
		const summary = await callTool(token, "review_summary", { videoId });
		expect(summary.isError).toBeFalsy();
		expect(payload(summary).counts).toMatchObject({ openThreads: 1, resolvedThreads: 0 });
	});

	it("comment_context returns the thread and what the reviewer drew", async () => {
		const token = await insertKey(ADMIN, ["videos:read", "comments:read", "comments:write"]);
		const annotation = {
			v: 1,
			shapes: [{ type: "rect", color: "red", width: 0.004, x: 0.1, y: 0.2, w: 0.3, h: 0.2 }],
		};
		const root = await api(token, "comments.create", {
			videoId,
			text: "This box",
			timestampSeconds: 4,
			annotation,
		});
		expect(root.isError, JSON.stringify(root.content)).toBeFalsy();
		const rootId = (payload(root).comment as Comment).id;
		const reply = await api(token, "comments.create", { videoId, parentId: rootId, text: "On it" });
		const replyId = (payload(reply).comment as Comment).id;

		const context = await callTool(token, "comment_context", { commentId: replyId });
		expect(context.isError).toBeFalsy();
		const thread = payload(context).thread as { id: string; annotation?: unknown }[];
		expect(thread.map((c) => c.id)).toEqual([rootId, replyId]);
		expect(thread[0]?.annotation).toEqual(annotation);

		const onRoot = await callTool(token, "comment_context", { commentId: rootId });
		const overlay = payload(onRoot).annotationOverlay as { svg: string; width: number };
		expect(overlay.width).toBe(640);
		expect(overlay.svg).toMatch(/^<svg /);
		expect(String(payload(onRoot).notes)).toContain("No media:read scope");
	});

	it("watch_video degrades gracefully while the video isn't ready", async () => {
		const token = await insertKey(ADMIN, ["videos:read", "media:read"]);
		const watched = await callTool(token, "watch_video", { videoId });
		expect(watched.isError).toBeFalsy();
		expect(payload(watched).frames).toEqual([]);
		expect(String(payload(watched).notes)).toContain("uploading");
	});

	it("watch_video returns frames as images and notes a missing transcript", async () => {
		await getDb(env)
			.update(videos)
			.set({ status: "ready", muxAssetId: "asset-1", muxPlaybackId: "pb-1", durationSeconds: 80 })
			.where(eq(videos.id, videoId));
		const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
		const fetched: string[] = [];
		vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
			const url = String(input instanceof Request ? input.url : input);
			fetched.push(url);
			if (url.startsWith("https://image.mux.com/")) {
				return new Response(jpeg, { headers: { "content-type": "image/jpeg" } });
			}
			return new Response("nope", { status: 500 });
		});
		const token = await insertKey(ADMIN, ["videos:read", "media:read"]);
		const watched = await callTool(token, "watch_video", { videoId, frameCount: 8 }, await muxSigningEnv());
		expect(watched.isError).toBeFalsy();
		expect((payload(watched).frames as unknown[]).length).toBe(8);
		const images = watched.content.filter((c) => c.type === "image");
		expect(images).toHaveLength(6);
		expect(images[0]).toMatchObject({ mimeType: "image/jpeg", data: btoa(String.fromCharCode(...jpeg)) });
		expect(fetched.filter((u) => u.startsWith("https://image.mux.com/"))).toHaveLength(6);
		expect(payload(watched).transcript).toBeNull();
		expect(String(payload(watched).notes)).toContain("Transcript unavailable");
	});

	it("upload_instructions picks one PUT for small files and multipart for large ones", async () => {
		const token = await insertKey(ADMIN, ["uploads:write", "videos:write"]);
		const large = await callTool(token, "upload_instructions", {
			filePath: "/Volumes/Card/A001_C003.mov",
			folderId,
			sizeBytes: 150_000_000,
			kind: "raw",
		});
		const file = payload(large).file as { contentType: string; partCount: number };
		expect(file).toMatchObject({ contentType: "video/quicktime", partCount: 3 });
		expect(JSON.stringify(payload(large).manual)).toContain("uploads.sign_parts");

		const small = await callTool(token, "upload_instructions", {
			filePath: "/tmp/clip.mp4",
			folderId,
			sizeBytes: 5_000_000,
		});
		const manual = JSON.stringify(payload(small).manual);
		expect(manual).toContain("curl -sS -X PUT --data-binary");
		expect(manual).not.toContain("uploads.start");
	});
});
