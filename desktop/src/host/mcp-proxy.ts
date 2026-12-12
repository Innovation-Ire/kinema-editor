// /mcp for the local host: the Worker's own MCP server, plus desktop tools.
// The Worker's server can't gain tools without a Worker change, so this sits
// in front of it: tools/list gets the local tools appended, tools/call for a
// local tool is answered here, everything else passes through unchanged.
// Streamable HTTP responses are JSON or SSE; both are handled.
import type { LocalRoutesDeps } from "./local-routes.ts";
import { fileInfo, LocalApiError, openWorkspace, type PresentInput, present } from "./local-routes.ts";

type JsonRpcRequest = {
	jsonrpc: "2.0";
	id?: string | number | null;
	method: string;
	params?: Record<string, unknown>;
};
type JsonRpcResponse = {
	jsonrpc: "2.0";
	id: string | number | null;
	result?: Record<string, unknown>;
	error?: unknown;
};

const seconds = { type: "number", minimum: 0 };

export const LOCAL_TOOLS = [
	{
		name: "local_workspaces",
		title: "Local workspaces",
		description:
			"Folders open in Kinema Desktop as local workspaces: their Kinema folder ids (raws/ as raw clips, output/ as cuts) and counts. Start here to find local renders.",
		inputSchema: { type: "object", properties: {} },
		annotations: { readOnlyHint: true },
	},
	{
		name: "local_open_workspace",
		title: "Open a workspace",
		description:
			"Open a folder in Kinema Desktop so its renders are indexed in place (never copied): raws/ become raw clips, output/final_N files versions of a cut, suffixed files variants.",
		inputSchema: {
			type: "object",
			properties: { path: { type: "string", description: "Absolute path of the project folder." } },
			required: ["path"],
		},
	},
	{
		name: "local_file",
		title: "Find a file's video",
		description:
			"The local Kinema video for a file in an open workspace, e.g. /project/output/final_3.mp4, with its video id, stack, version and variant.",
		inputSchema: {
			type: "object",
			properties: { path: { type: "string", description: "Absolute path of the file." } },
			required: ["path"],
		},
		annotations: { readOnlyHint: true },
	},
	{
		name: "local_present",
		title: "Show in Kinema Desktop",
		description:
			"Show a video to the human in the Kinema Desktop window: seek to t, loop a range, compare with another version or variant, or open a comment thread. Use it instead of opening QuickTime after a render.",
		inputSchema: {
			type: "object",
			properties: {
				videoId: { type: "string", description: "Local video id. Give this or path." },
				path: { type: "string", description: "Absolute path of a file in an open workspace." },
				t: { ...seconds, description: "Seconds to seek to." },
				range: {
					type: "object",
					properties: { start: seconds, end: seconds },
					required: ["start", "end"],
					description: "A stretch to loop, in seconds.",
				},
				compareWith: { type: "string", description: "Another video id to compare side by side." },
				showCommentId: { type: "string", description: "A comment to open." },
			},
		},
	},
] as const;

const LOCAL_TOOL_NAMES = new Set<string>(LOCAL_TOOLS.map((t) => t.name));

const LOCAL_INSTRUCTIONS = `

Kinema Desktop (local mode): this server is the local Kinema on this Mac, indexing workspace folders in place. local_workspaces lists them; local_file finds the video for a render's path; local_present shows a video to the human (seek, range, compare, comment). Comments the human leaves are read with the normal tools (review_summary, comment_context).`;

function toolResult(value: unknown, isError = false) {
	return {
		content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
		...(isError ? { isError: true } : { structuredContent: value as Record<string, unknown> }),
	};
}

async function callLocalTool(
	deps: LocalRoutesDeps,
	token: string,
	name: string,
	args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	const caller = deps.callerFor(token);
	if (!caller) return toolResult({ error: "This MCP key isn't a local token." }, true);
	try {
		switch (name) {
			case "local_workspaces":
				return toolResult({ workspaces: deps.workspaces() });
			case "local_open_workspace":
				return toolResult(await openWorkspace(deps, args.path));
			case "local_file":
				return toolResult(fileInfo(deps, args.path));
			case "local_present":
				return toolResult(await present(deps, caller, args as PresentInput));
			default:
				return toolResult({ error: `Unknown tool ${name}` }, true);
		}
	} catch (error) {
		if (error instanceof LocalApiError) {
			return toolResult(
				{
					error: `${error.status} ${error.code}: ${error.message}${error.hint ? ` Hint: ${error.hint}` : ""}`,
				},
				true,
			);
		}
		throw error;
	}
}

/** JSON-RPC messages from a JSON or SSE body. */
function parseMessages(text: string, contentType: string): JsonRpcResponse[] {
	if (/event-stream/i.test(contentType)) {
		const out: JsonRpcResponse[] = [];
		for (const event of text.split(/\r?\n\r?\n/)) {
			const data = event
				.split(/\r?\n/)
				.filter((line) => line.startsWith("data:"))
				.map((line) => line.slice(5).replace(/^ /, ""))
				.join("\n");
			if (data) out.push(JSON.parse(data) as JsonRpcResponse);
		}
		return out;
	}
	const parsed = JSON.parse(text) as JsonRpcResponse | JsonRpcResponse[];
	return Array.isArray(parsed) ? parsed : [parsed];
}

function encodeMessages(messages: JsonRpcResponse[], contentType: string, single: boolean): string {
	if (/event-stream/i.test(contentType)) {
		return messages.map((m) => `event: message\ndata: ${JSON.stringify(m)}\n\n`).join("");
	}
	return JSON.stringify(single && messages.length === 1 ? messages[0] : messages);
}

/** The same request with its (already read) body. */
function withBody(request: Request, body: string): Request {
	return new Request(request.url, { method: request.method, headers: request.headers, body });
}

export type McpProxyOptions = {
	deps: LocalRoutesDeps;
	/** The Worker's own /mcp, in process. */
	forward(request: Request): Promise<Response>;
};

export async function handleMcp(request: Request, opts: McpProxyOptions): Promise<Response> {
	if (request.method !== "POST") return await opts.forward(request);
	const raw = await request.text();
	let parsed: JsonRpcRequest | JsonRpcRequest[];
	try {
		parsed = JSON.parse(raw) as JsonRpcRequest | JsonRpcRequest[];
	} catch {
		return await opts.forward(withBody(request, raw));
	}
	const single = !Array.isArray(parsed);
	const messages = Array.isArray(parsed) ? parsed : [parsed];
	const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization")?.trim() ?? "")?.[1] ?? "";

	// A lone call to a local tool never reaches the Worker.
	const call = messages.length === 1 ? messages[0] : undefined;
	const toolName = call?.method === "tools/call" ? String(call.params?.name ?? "") : "";
	if (call && LOCAL_TOOL_NAMES.has(toolName)) {
		if (!opts.deps.callerFor(token)) {
			return Response.json(
				{ error: { code: "unauthenticated", message: "Send the local token from ~/.kinema/local.json." } },
				{ status: 401, headers: { "WWW-Authenticate": 'Bearer realm="kinema-local"' } },
			);
		}
		const result = await callLocalTool(
			opts.deps,
			token,
			toolName,
			(call.params?.arguments ?? {}) as Record<string, unknown>,
		);
		const response: JsonRpcResponse = { jsonrpc: "2.0", id: call.id ?? null, result };
		const accept = request.headers.get("accept") ?? "";
		const type =
			accept.includes("application/json") || !accept.includes("text/event-stream")
				? "application/json"
				: "text/event-stream";
		return new Response(encodeMessages([response], type, single), { headers: { "content-type": type } });
	}

	const upstream = await opts.forward(withBody(request, raw));
	const methods = new Map(messages.filter((m) => m.id !== undefined).map((m) => [m.id, m.method]));
	if (![...methods.values()].some((m) => m === "tools/list" || m === "initialize") || !upstream.ok) {
		return upstream;
	}
	const contentType = upstream.headers.get("content-type") ?? "application/json";
	const replies = parseMessages(await upstream.text(), contentType);
	for (const reply of replies) {
		const method = methods.get(reply.id);
		if (!reply.result) continue;
		if (method === "tools/list" && Array.isArray(reply.result.tools)) {
			reply.result.tools = [...reply.result.tools, ...LOCAL_TOOLS];
		}
		if (method === "initialize" && typeof reply.result.instructions === "string") {
			reply.result.instructions += LOCAL_INSTRUCTIONS;
		}
	}
	const headers = new Headers(upstream.headers);
	headers.delete("content-length");
	return new Response(encodeMessages(replies, contentType, single), { status: upstream.status, headers });
}
