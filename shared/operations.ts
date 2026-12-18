// The cloud operation registry: every cloud API endpoint, once. It is the single source
// for routing checks, scope and constraint enforcement (apps/worker/api/enforce.ts),
// the audit log's operation names, event types, the MCP tools (/mcp), the
// OpenAPI document (/openapi.json) and the agent docs (/llms.txt, /docs.md).
// An endpoint that isn't here doesn't exist: an API key calling it gets 403,
// and apps/worker/test/registry.test.ts fails if a Hono route has no entry or an
// entry lacks a schema, description, example or event list.
//
// Entries live in one file per area (shared/operations/*.ts) so they sit next
// to each other by topic; this file defines their shape and joins them.
// Paths use Hono's `:param` syntax and are relative to /api.

import type { z } from "zod";
import type { EventType, Scope } from "./api.ts";
import type { ErrorCode } from "./contract.ts";
import { ATTACHMENT_OPERATIONS } from "./operations/attachments.ts";
import { COMMENT_OPERATIONS } from "./operations/comments.ts";
import { CONFORM_OPERATIONS } from "./operations/conform.ts";
import { FILE_OPERATIONS } from "./operations/files.ts";
import { FOLDER_OPERATIONS } from "./operations/folders.ts";
import { IDENTITY_OPERATIONS } from "./operations/identity.ts";
import { LIBRARY_OPERATIONS } from "./operations/library.ts";
import { MEDIA_INDEX_OPERATIONS } from "./operations/media-index.ts";
import { PLATFORM_OPERATIONS } from "./operations/platform.ts";
import { QC_OPERATIONS } from "./operations/qc.ts";
import { SELECT_OPERATIONS } from "./operations/selects.ts";
import { SOCIAL_OPERATIONS } from "./operations/social.ts";
import { STORAGE_OPERATIONS } from "./operations/storage.ts";
import { VIDEO_OPERATIONS } from "./operations/videos.ts";

export type HttpMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

/**
 * How a key's folder and kind constraints apply:
 * - "path": a path parameter names a folder, video, comment or upload
 *   (apps/worker/api/enforce.ts PATH_RESOLVERS); one outside the key's folders or
 *   kinds is 404, like a missing one.
 * - "filtered": team-wide, and the handler filters its results to the key.
 * - "refused": team-wide and not filterable: constrained keys get 403.
 * - "self": the caller's own things (keys, webhooks, whoami, batch), no folder rule.
 */
export type Access = "path" | "filtered" | "refused" | "self";

/**
 * Resources named in the BODY that the key must be able to see; anything
 * outside (or missing) is 403 outside_key_constraints. Fields are dotted
 * paths; `*` walks an array: "create.*.videoId".
 */
export type BodyRule = {
	/** Folder ids. null means the top level; so does a missing field when `absentIsTopLevel`. */
	folders?: readonly { field: string; absentIsTopLevel?: boolean; action: string }[];
	/** Video ids (a string or an array of them). */
	videos?: readonly { field: string; action: string }[];
	/** Comment ids (a string or an array of them). */
	comments?: readonly { field: string; action: string }[];
	/** A video kind the key must be allowed to use. */
	kind?: string;
};

export type Example = {
	/** What the example shows, when an operation has several. */
	title?: string;
	params?: Record<string, string>;
	query?: Record<string, string | number | boolean>;
	headers?: Record<string, string>;
	body?: unknown;
	response: { status: number; body: unknown };
};

export type Operation = {
	/** Stable id "<area>.<action>", action in snake_case. The MCP tool name is the id with "." -> "_". */
	id: string;
	method: HttpMethod;
	path: string;
	/** The one scope it needs; null for operations any authenticated caller may use (whoami, batch). */
	scope: Scope | null;
	access: Access;
	/** One line, imperative: docs headings, OpenAPI summaries, MCP tool titles. */
	summary: string;
	/** When to use it rather than its neighbours, units, limits and what to call next. */
	description: string;
	/** The key's user must have this role or better, whatever the scopes. */
	minRole?: "member" | "admin";
	params?: z.ZodObject;
	query?: z.ZodObject;
	/** JSON request body. */
	body?: z.ZodType;
	/** A non-JSON request body (the single-request file upload). */
	rawBody?: { contentType: string; description: string };
	/** Success status and JSON body. */
	status: 200 | 201 | 202;
	response: z.ZodType;
	/** Other success content types (e.g. text/vtt for a transcript), documented only. */
	alsoReturns?: readonly string[];
	/** Values accepted by `expand=`. */
	expand?: readonly string[];
	/** Events a successful call emits. Empty for reads and for writes that change nothing visible. */
	events: readonly EventType[];
	/** Body fields that decide the scope (e.g. resolving a comment needs comments:resolve). */
	bodyScopes?: Readonly<Record<string, Scope>>;
	bodyRules?: BodyRule;
	/** Accepts `?dryRun=true`. */
	dryRun?: true;
	/** Honours If-Match (412 precondition_failed when stale). */
	ifMatch?: true;
	/** Accepts Idempotency-Key. Default: true for POST, PATCH and PUT; false here opts out (streamed bodies). */
	idempotent?: boolean;
	/** Error codes worth knowing for this operation, beyond the common ones. */
	errors?: readonly ErrorCode[];
	/** Not exposed as an MCP tool (sockets, streams, binary bodies). */
	mcp?: false;
	examples: readonly [Example, ...Example[]];
};

export const OPERATIONS = [
	...IDENTITY_OPERATIONS,
	...FOLDER_OPERATIONS,
	...VIDEO_OPERATIONS,
	...FILE_OPERATIONS,
	...COMMENT_OPERATIONS,
	...ATTACHMENT_OPERATIONS,
	...PLATFORM_OPERATIONS,
	...SELECT_OPERATIONS,
	...STORAGE_OPERATIONS,
	...SOCIAL_OPERATIONS,
	...QC_OPERATIONS,
	...MEDIA_INDEX_OPERATIONS,
	...CONFORM_OPERATIONS,
	...LIBRARY_OPERATIONS,
] as const satisfies readonly Operation[];

export type OperationId = (typeof OPERATIONS)[number]["id"];

const BY_ID = new Map<string, Operation>((OPERATIONS as readonly Operation[]).map((op) => [op.id, op]));

export function operationById(id: string): Operation | undefined {
	return BY_ID.get(id);
}

/** Does the operation take an Idempotency-Key? */
export function acceptsIdempotencyKey(op: Operation): boolean {
	return op.idempotent ?? (op.method !== "GET" && op.method !== "DELETE");
}

/** "videos.bulk_update" -> "videos_bulk_update". */
export function toolName(id: string): string {
	return id.replaceAll(".", "_");
}

// Standalone editor contracts live in ./operations/editor.ts. Import that registry
// directly on the host; it must not enter this cloud route/MCP operation set.
