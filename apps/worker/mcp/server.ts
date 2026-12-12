// The MCP server for one request: built fresh per request (stateless), with
// only the tools the caller's effective scopes allow.
import { McpServer } from "@modelcontextprotocol/server";
import { AGENT_TOOLS, registerAgentTools, registerPrompts } from "./agent-tools.ts";
import { apiToolGet, registerApiTools } from "./api-tool.ts";
import { createToolContext } from "./context.ts";
import { docsMarkdown } from "./docs.ts";
import type { ApiCallOptions, McpCaller } from "./internal-api.ts";
import { operationToolGet, registerOperationTools } from "./operation-tools.ts";
import type { Site } from "./site.ts";

const instructions = (
	site: Site,
) => `Kinema is a video review app: folders of cuts (edits under review) and raw clips (footage), with comments pinned to timestamps in seconds.
A cut's stack holds its versions (v1, v2, …); a version can have variants (alternatives side by side, e.g. two grades); the stack's head is the current one (isHead).
Start with kinema_overview. watch_video shows a video (frames, transcript); review_summary and comment_context read feedback; find searches titles, comments and transcripts; upload_instructions for a local file.
Everything else goes through api: pass an operation id from its list and args (e.g. api {op: "comments.create", args: {videoId, text, timestampSeconds}}); api_schema gives an operation's field types. Lists return {data, nextCursor}. Writes take idempotencyKey, PATCHes ifMatch, deletes args.dryRun.
Errors read "<status> <code>: <message> Hint: <what to do>"; insufficient_scope names the scope your key lacks. Full guide: ${site.apiOrigin}/docs.md (also the kinema://docs resource).`;

const opsInstructions = (site: Site) => `${instructions(site)}
This connection lists one tool per operation as well (videos_get, comments_create, …): use them instead of api if you prefer.`;

/**
 * Which tools to list:
 * - "lean" (default): the composite tools plus `api` and `api_schema`, a few
 *   thousand tokens whatever the key's scopes.
 * - "ops": also one tool per operation with its full schema (/mcp?tools=ops),
 *   the v2 surface, for clients that want typed per-operation tools.
 */
export type McpSurface = "lean" | "ops";

export function createKinemaServer(caller: McpCaller, surface: McpSurface = "lean"): McpServer {
	const server = new McpServer(
		{ name: "kinema", version: "3.0.0" },
		{ instructions: surface === "ops" ? opsInstructions(caller.site) : instructions(caller.site) },
	);
	const context = createToolContext(caller);
	registerAgentTools(server, context);
	registerApiTools(server, context);
	if (surface === "ops") registerOperationTools(server, context);
	registerPrompts(server, context);
	server.registerResource(
		"docs",
		"kinema://docs",
		{ title: "Kinema API and MCP guide", mimeType: "text/markdown" },
		async (uri) => ({
			contents: [{ uri: uri.href, mimeType: "text/markdown", text: docsMarkdown(caller.site) }],
		}),
	);
	return server;
}

/**
 * The GET a tools/call makes first, when its arguments alone say which: `api`
 * and per-operation tools on a GET operation, wait_for_video_ready. Null for
 * anything else (a write, a composite that starts with several calls).
 */
export function firstToolGet(
	surface: McpSurface,
	name: string,
	args: unknown,
): { path: string; query?: ApiCallOptions["query"] } | null {
	if (name === "api") return apiToolGet(args);
	const composite = AGENT_TOOLS.find((tool) => tool.name === name);
	if (composite) return composite.firstGet(args);
	return surface === "ops" ? operationToolGet(name, args) : null;
}
