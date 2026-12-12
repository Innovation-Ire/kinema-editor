// Registry entries for the platform: the event log and its live stream,
// outgoing webhooks, API keys, the audit log, POST /batch and the realtime
// sockets the web app uses.
import { z } from "zod";
import {
	apiKeySchema,
	apiKeySecretSchema,
	auditEntrySchema,
	batchBody,
	batchResultSchema,
	createApiKeyBody,
	createWebhookBody,
	EVENT_TYPES,
	eventListSchema,
	kinemaEventSchema,
	MAX_BATCH_REQUESTS,
	updateApiKeyBody,
	updateWebhookBody,
	webhookDeliverySchema,
	webhookSchema,
	webhookSecretSchema,
} from "../api.ts";
import { listOf } from "../contract.ts";
import { lazySchema } from "../lazy.ts";
import type { Operation } from "../operations.ts";
import { boolParam, enumListParam, epochMsParam, pageQuery } from "../query.ts";
import {
	EX_DELIVERY,
	EX_EVENT,
	EX_FOLDER,
	EX_KEY,
	EX_USER_SUMMARY,
	EX_VIDEO,
	EX_WEBHOOK,
	exError,
	T0,
} from "./examples.ts";

// ---------------------------------------------------------------------------
// Shared pieces

const webhookParams = lazySchema(() =>
	z.object({
		webhookId: z.string().describe("Webhook id, from GET /webhooks or POST /webhooks."),
	}),
);
const keyParams = lazySchema(() =>
	z.object({
		keyId: z.string().describe("API key id, from GET /keys or GET /whoami (not the secret)."),
	}),
);
const videoRoomParams = lazySchema(() =>
	z.object({
		videoId: z.string().describe("Video id whose page the socket follows."),
	}),
);

/** Filters shared by GET /events and GET /events/stream. */
const eventFilters = {
	cursor: lazySchema(() =>
		z
			.string()
			.min(1)
			.max(1000)
			.optional()
			.describe(
				"Return events after this one: nextCursor from the previous call, or an event id. Omit to start at the oldest event kept (90 days).",
			),
	),
	after: lazySchema(() => z.string().min(1).max(1000).optional().describe("Alias of cursor.")),
	types: lazySchema(() => enumListParam(EVENT_TYPES, "Only these event types")),
	video: lazySchema(() => z.string().min(1).max(200).optional().describe("Only events about this video id.")),
	folder: lazySchema(() =>
		z
			.string()
			.min(1)
			.max(200)
			.optional()
			.describe("Only events in this folder id and every folder below it."),
	),
};

export const MAX_EVENT_WAIT_SECONDS = 25;

const EX_KEY_SECRET = "knm_Ab3dQ8pLujzPdeIgxLdGncfBAepfJBdKhoOOLdKLzdocJisAjIhKtJRlgLKOmxgJ";
const EX_WEBHOOK_SECRET = "whsec_n7Qk2VbL9xYc4Rt1mZp8sHf3Wd6Ja0Ue5Go2Ki7Bv4c";

const EX_AUDIT = {
	id: 5531,
	createdAt: T0 - 120_000,
	actor: { user: EX_USER_SUMMARY, keyId: EX_KEY.id, keyName: EX_KEY.name },
	operation: "comments.create",
	method: "POST",
	path: "/api/comments",
	status: 201,
	ip: "203.0.113.7",
	userAgent: "kinema-agent/1.0",
	requestId: "req_8f2c1a",
	targetIds: [],
};

// ---------------------------------------------------------------------------

export const PLATFORM_OPERATIONS = [
	// Events
	{
		id: "events.list",
		method: "GET",
		path: "/events",
		scope: "events:read",
		access: "filtered",
		summary: "List events after a cursor, optionally waiting for new ones",
		description:
			"The event log: every write in the team, oldest first, kept 90 days. Poll it with the nextCursor of the previous call to see what changed since; nextCursor is always set, even on an empty page, because the log is a tail. `wait` (seconds, at most 25) turns the call into a long-poll that returns as soon as a matching event arrives. Use this when an agent checks in now and then; use GET /events/stream for a live connection and POST /webhooks when Kinema should call you. A key only sees events inside its scopes (each area needs its read scope, key events need keys:manage) and its folder and kind limits.",
		query: lazySchema(() =>
			z.object({
				...eventFilters,
				limit: pageQuery.limit,
				wait: z.coerce
					.number()
					.int()
					.min(0)
					.max(MAX_EVENT_WAIT_SECONDS)
					.default(0)
					.describe(
						`Seconds to wait for a matching event when there is none yet, 0 to ${MAX_EVENT_WAIT_SECONDS}. Default 0: answer at once.`,
					),
			}),
		),
		status: 200,
		response: eventListSchema,
		events: [],
		errors: ["invalid_cursor", "invalid_query"],
		examples: [
			{
				title: "New comments since the last poll, waiting up to 25 seconds",
				query: { cursor: "1041", types: "comment.created", wait: 25 },
				response: { status: 200, body: { data: [EX_EVENT], nextCursor: "1042" } },
			},
			{
				title: "Caught up",
				query: { cursor: "1042", folder: EX_FOLDER.id },
				response: { status: 200, body: { data: [], nextCursor: "1042" } },
			},
		],
	},
	{
		id: "events.stream",
		method: "GET",
		path: "/events/stream",
		scope: "events:read",
		access: "filtered",
		summary: "Stream events live over server-sent events",
		description:
			"The event log as a text/event-stream: each event is one `data:` frame (an Event as JSON) with `id:` set to its id, followed live as they happen. Reconnect with the Last-Event-ID header (EventSource does it for you) or `cursor` to resume without gaps; with neither, the stream starts at the newest event. Comment lines keep the connection alive every 15 seconds, and the server closes the stream after 10 minutes or when the key loses access, so reconnect. Same filters and visibility as GET /events; prefer GET /events with `wait` for clients that can't hold a stream open (MCP tools, serverless functions).",
		query: lazySchema(() => z.object(eventFilters)),
		status: 200,
		response: lazySchema(() => kinemaEventSchema.describe("Each SSE data frame is one Event.")),
		alsoReturns: ["text/event-stream"],
		events: [],
		errors: ["invalid_cursor", "invalid_query"],
		mcp: false,
		examples: [
			{
				title: "Resume after event 1041 (one frame shown)",
				headers: { "Last-Event-ID": "1041" },
				query: { types: "comment.created,comment.resolved" },
				response: { status: 200, body: EX_EVENT },
			},
		],
	},

	// Outgoing webhooks
	{
		id: "webhooks.list",
		method: "GET",
		path: "/webhooks",
		scope: "webhooks:manage",
		access: "self",
		summary: "List webhook subscriptions",
		description:
			"Your webhook subscriptions, oldest first (admins see everyone's). Secrets are never listed: they are shown once, by POST /webhooks and POST /webhooks/:webhookId/rotate-secret. lastDeliveryAt and lastDeliveryStatus show at a glance whether a subscription is healthy; GET /webhooks/:webhookId/deliveries has the detail.",
		query: lazySchema(() => z.object(pageQuery)),
		status: 200,
		response: lazySchema(() => listOf(webhookSchema)),
		events: [],
		examples: [{ response: { status: 200, body: { data: [EX_WEBHOOK], nextCursor: null } } }],
	},
	{
		id: "webhooks.create",
		method: "POST",
		path: "/webhooks",
		scope: "webhooks:manage",
		access: "self",
		summary: "Subscribe an HTTPS URL to events",
		description:
			'Kinema POSTs each matching event to the URL as JSON, signed with `Kinema-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>" keyed by the secret>`. Answer 2xx within 10 seconds; failures retry with backoff (1 minute doubling to 1 hour) for 24 hours, and a subscription failing for 3 days is disabled. The secret is returned only here: store it. Filter with eventTypes and folderIds; a subscription never receives events its owner (or the key that created it) can\'t see. Use webhooks when Kinema should call you; poll GET /events otherwise.',
		body: createWebhookBody,
		status: 201,
		response: webhookSecretSchema,
		events: [],
		errors: ["invalid_webhook_url", "not_found", "outside_key_constraints"],
		examples: [
			{
				body: {
					url: EX_WEBHOOK.url,
					description: "Notify CI when a cut is approved",
					eventTypes: ["video.updated", "comment.created"],
				},
				response: { status: 201, body: { webhook: EX_WEBHOOK, secret: EX_WEBHOOK_SECRET } },
			},
			{
				title: "A private address",
				body: { url: "https://10.0.0.5/hook" },
				response: {
					status: 400,
					body: exError("invalid_webhook_url", "Private and internal addresses are not allowed."),
				},
			},
		],
	},
	{
		id: "webhooks.update",
		method: "PATCH",
		path: "/webhooks/:webhookId",
		scope: "webhooks:manage",
		access: "self",
		summary: "Change, pause or resume a webhook subscription",
		description:
			"Send only the fields to change; fields left out stay as they are. `enabled: false` pauses deliveries; `enabled: true` resumes them and clears a disabled-after-failures state. Set eventTypes or folderIds to null to receive everything (that you can see).",
		params: webhookParams,
		body: updateWebhookBody,
		status: 200,
		response: lazySchema(() => z.object({ webhook: webhookSchema })),
		events: [],
		errors: ["invalid_webhook_url", "not_found", "outside_key_constraints"],
		examples: [
			{
				title: "Pause",
				params: { webhookId: EX_WEBHOOK.id },
				body: { enabled: false },
				response: { status: 200, body: { webhook: { ...EX_WEBHOOK, enabled: false } } },
			},
		],
	},
	{
		id: "webhooks.delete",
		method: "DELETE",
		path: "/webhooks/:webhookId",
		scope: "webhooks:manage",
		access: "self",
		summary: "Delete a webhook subscription and its delivery history",
		description:
			"Stops deliveries at once (queued ones are dropped) and deletes the delivery history. Returns the deleted subscription. To stop deliveries for a while instead, PATCH it with enabled false.",
		params: webhookParams,
		status: 200,
		response: lazySchema(() => z.object({ webhook: webhookSchema })),
		events: [],
		errors: ["not_found"],
		examples: [
			{ params: { webhookId: EX_WEBHOOK.id }, response: { status: 200, body: { webhook: EX_WEBHOOK } } },
		],
	},
	{
		id: "webhooks.rotate_secret",
		method: "POST",
		path: "/webhooks/:webhookId/rotate-secret",
		scope: "webhooks:manage",
		access: "self",
		summary: "Replace a webhook's signing secret",
		description:
			"Issues a new signing secret, returned only here; deliveries are signed with it from now on and the old one stops at once, so update the receiver right after.",
		params: webhookParams,
		status: 200,
		response: webhookSecretSchema,
		events: [],
		errors: ["not_found"],
		examples: [
			{
				params: { webhookId: EX_WEBHOOK.id },
				response: { status: 200, body: { webhook: EX_WEBHOOK, secret: EX_WEBHOOK_SECRET } },
			},
		],
	},
	{
		id: "webhooks.test",
		method: "POST",
		path: "/webhooks/:webhookId/test",
		scope: "webhooks:manage",
		access: "self",
		summary: "Send a signed test event to a webhook now",
		description:
			"POSTs a synthetic event (id 0, the subscription's first event type, empty data) to the URL right away, signed like a real one, and returns the recorded delivery with test true. It updates lastDeliveryAt and lastDeliveryStatus but never the failure clock, so a failing test can't disable the subscription. Use it to check a receiver's signature verification.",
		params: webhookParams,
		status: 200,
		response: lazySchema(() => z.object({ delivery: webhookDeliverySchema })),
		events: [],
		errors: ["not_found"],
		examples: [
			{
				params: { webhookId: EX_WEBHOOK.id },
				response: {
					status: 200,
					body: {
						delivery: { ...EX_DELIVERY, id: "d_test", eventId: 0, eventType: "video.updated", test: true },
					},
				},
			},
		],
	},
	{
		id: "webhooks.deliveries",
		method: "GET",
		path: "/webhooks/:webhookId/deliveries",
		scope: "webhooks:manage",
		access: "self",
		summary: "List a webhook's delivery attempts, newest first",
		description:
			"Every attempt to deliver an event to the subscription, newest first, kept 30 days: HTTP status (null on a network error), error, duration in milliseconds, and when the next retry is due. Filter test=true or test=false to separate POST /webhooks/:webhookId/test sends from real ones.",
		params: webhookParams,
		query: lazySchema(() =>
			z.object({
				...pageQuery,
				test: boolParam.optional().describe("true: only test deliveries; false: only real ones."),
			}),
		),
		status: 200,
		response: lazySchema(() => listOf(webhookDeliverySchema)),
		events: [],
		errors: ["not_found"],
		examples: [
			{
				params: { webhookId: EX_WEBHOOK.id },
				query: { limit: 20 },
				response: { status: 200, body: { data: [EX_DELIVERY], nextCursor: null } },
			},
		],
	},

	// API keys
	{
		id: "keys.list",
		method: "GET",
		path: "/keys",
		scope: "keys:manage",
		access: "self",
		summary: "List API keys, newest first",
		description:
			"Your API keys, newest first, revoked ones included (revokedAt set); admins see every key in the team. Expired keys are deleted, so they drop out of the list. Secrets are never listed, only a hint (knm_ and the next 8 characters). GET /whoami describes the key you are calling with.",
		query: lazySchema(() => z.object(pageQuery)),
		status: 200,
		response: lazySchema(() => listOf(apiKeySchema)),
		events: [],
		examples: [{ response: { status: 200, body: { data: [EX_KEY], nextCursor: null } } }],
	},
	{
		id: "keys.create",
		method: "POST",
		path: "/keys",
		scope: "keys:manage",
		access: "self",
		summary: "Create an API key",
		description:
			"Creates a key that acts as you, with the scopes and limits you give (a preset, scopes, or both). The secret (`knm_` and 64 letters) is returned only here. No escalation: each scope must be one you have, and a key created by a key inherits that key's folder, kind, IP and rate limits (unless narrowed) and can't outlive it. Expiry defaults to 90 days. Give an agent the narrowest key that does its job: a preset like reviewer plus folderIds.",
		body: createApiKeyBody,
		status: 201,
		response: apiKeySecretSchema,
		events: ["key.created"],
		errors: ["insufficient_scope", "outside_key_constraints", "invalid_folder"],
		examples: [
			{
				title: "A reviewer key limited to one folder",
				body: {
					name: "Review agent",
					preset: "reviewer",
					constraints: { folderIds: [EX_FOLDER.id] },
				},
				response: { status: 201, body: { key: EX_KEY, secret: EX_KEY_SECRET } },
			},
			{
				title: "A scope you don't have",
				body: { name: "Admin agent", scopes: ["audit:read"] },
				response: {
					status: 403,
					body: exError("insufficient_scope", "You can't grant audit:read: you don't have it."),
				},
			},
		],
	},
	{
		id: "keys.update",
		method: "PATCH",
		path: "/keys/:keyId",
		scope: "keys:manage",
		access: "self",
		summary: "Rename an API key or narrow what it can do",
		description:
			"Rename a key, or narrow it: remove scopes, tighten constraints (send only those to change; fields left out stay as they are), or bring the expiry forward. A key can never be widened; make a new one instead. Only your own keys (admins can see others' but only revoke them).",
		params: keyParams,
		body: updateApiKeyBody,
		status: 200,
		response: lazySchema(() => z.object({ key: apiKeySchema })),
		events: ["key.updated"],
		errors: ["not_found", "insufficient_scope", "outside_key_constraints", "api_key_revoked", "forbidden"],
		examples: [
			{
				title: "Drop comments:write",
				params: { keyId: EX_KEY.id },
				body: { scopes: ["team:read", "folders:read", "videos:read", "media:read", "comments:read"] },
				response: {
					status: 200,
					body: {
						key: {
							...EX_KEY,
							scopes: ["team:read", "folders:read", "videos:read", "media:read", "comments:read"],
						},
					},
				},
			},
		],
	},
	{
		id: "keys.rotate",
		method: "POST",
		path: "/keys/:keyId/rotate",
		scope: "keys:manage",
		access: "self",
		summary: "Replace an API key with a new secret",
		description:
			"Issues a new key with the same name, scopes, limits and expiry, and a new id and secret (returned only here), and revokes the old key at once, so update every place that uses it. Use it after a leak, or on a schedule; DELETE /keys/:keyId revokes the key without a replacement.",
		params: keyParams,
		status: 200,
		response: apiKeySecretSchema,
		events: ["key.rotated"],
		errors: ["not_found", "forbidden", "api_key_revoked", "api_key_expired"],
		examples: [
			{
				params: { keyId: EX_KEY.id },
				response: {
					status: 200,
					body: { key: { ...EX_KEY, id: "k_agent_2", lastUsedAt: null }, secret: EX_KEY_SECRET },
				},
			},
		],
	},
	{
		id: "keys.revoke",
		method: "DELETE",
		path: "/keys/:keyId",
		scope: "keys:manage",
		access: "self",
		summary: "Revoke an API key",
		description:
			"The key stops working at once and for good (401 api_key_revoked). Your own keys, or any key if you are an admin; a key may revoke itself. Revoking a revoked key returns it unchanged. The key stays listed with revokedAt set, for the audit trail.",
		params: keyParams,
		status: 200,
		response: lazySchema(() => z.object({ key: apiKeySchema })),
		events: ["key.revoked"],
		errors: ["not_found"],
		examples: [
			{
				params: { keyId: EX_KEY.id },
				response: { status: 200, body: { key: { ...EX_KEY, revokedAt: T0 } } },
			},
		],
	},

	// Audit log
	{
		id: "audit.list",
		method: "GET",
		path: "/audit",
		scope: "audit:read",
		access: "refused",
		minRole: "admin",
		summary: "List the audit log, newest first",
		description:
			"One entry per write (every non-GET request, refused ones included) by people and keys: who, which key, the operation id, path, status, IP, user agent, request id and the resource ids in the path. Never bodies. Admins only. Filter by keyId, userId, operation, target (a resource id) and a time window (since/until, epoch milliseconds). Use GET /events for what changed; use this for who did what, and what was refused.",
		query: lazySchema(() =>
			z.object({
				...pageQuery,
				keyId: z.string().min(1).max(200).optional().describe("Only requests made with this API key id."),
				userId: z.string().min(1).max(200).optional().describe("Only requests by this user id."),
				operation: z
					.string()
					.min(1)
					.max(200)
					.optional()
					.describe('Only this operation id, e.g. "videos.update".'),
				target: z
					.string()
					.min(1)
					.max(200)
					.optional()
					.describe("Only requests whose path named this resource id."),
				since: epochMsParam.optional().describe("Only entries at or after this time, epoch milliseconds."),
				until: epochMsParam.optional().describe("Only entries before this time, epoch milliseconds."),
			}),
		),
		status: 200,
		response: lazySchema(() => listOf(auditEntrySchema)),
		events: [],
		errors: ["forbidden", "outside_key_constraints", "invalid_cursor"],
		examples: [
			{
				query: { keyId: EX_KEY.id, limit: 50 },
				response: { status: 200, body: { data: [EX_AUDIT], nextCursor: null } },
			},
		],
	},

	// Batch
	{
		id: "batch.run",
		method: "POST",
		path: "/batch",
		scope: null,
		access: "self",
		summary: `Run up to ${MAX_BATCH_REQUESTS} API requests in one call`,
		description: `Runs 1 to ${MAX_BATCH_REQUESTS} requests in order, each exactly as if sent alone: same authentication, scopes, key limits, audit log, Idempotency-Key and rate limit (each counts), and a request id of <this request id>.<index>. Results come back in order with their status, etag (the ETag header, unquoted) and JSON body; one failing doesn't stop the rest unless stopOnError is true. Paths are relative to /api with their query string. Not for file bodies, event streams or sockets, and batches don't nest. Prefer a bulk endpoint (POST /videos/bulk-update, POST /comments/bulk) when one fits: it is one write, not many.`,
		body: batchBody,
		status: 200,
		response: batchResultSchema,
		events: [],
		errors: ["invalid_batch", "invalid_body"],
		examples: [
			{
				title: "Read a video and post a comment",
				body: {
					requests: [
						{ method: "GET", path: `/videos/${EX_VIDEO.id}` },
						{
							method: "POST",
							path: "/comments",
							body: { videoId: EX_VIDEO.id, timestampSeconds: 12.5, text: "Logo is too small here." },
							idempotencyKey: "c-logo-1",
						},
					],
				},
				response: {
					status: 200,
					body: {
						results: [
							{ status: 200, skipped: false, etag: EX_VIDEO.etag, body: { video: EX_VIDEO } },
							{ status: 201, skipped: false, etag: null, body: { comment: { id: "c_logo" } } },
						],
					},
				},
			},
			{
				title: "Stop at the first error",
				body: {
					stopOnError: true,
					requests: [
						{ method: "PATCH", path: `/videos/${EX_VIDEO.id}`, ifMatch: "1", body: { title: "v3" } },
						{ method: "DELETE", path: `/videos/${EX_VIDEO.id}` },
					],
				},
				response: {
					status: 200,
					body: {
						results: [
							{
								status: 412,
								skipped: false,
								etag: null,
								body: exError("precondition_failed", "The resource changed since you read it."),
							},
							{ status: 0, skipped: true, etag: null, body: null },
						],
					},
				},
			},
		],
	},

	// Realtime sockets for the web app
	{
		id: "rooms.video",
		method: "GET",
		path: "/rooms/video/:videoId",
		scope: "events:read",
		access: "path",
		summary: "Open a video's live presence and change socket",
		description:
			"A WebSocket (send Upgrade: websocket; the answer is 101 Switching Protocols, not 200): who else is watching and where their playheads are, plus change signals for the video's comments and files. The web app's player uses it; agents should use GET /events or GET /events/stream instead.",
		params: videoRoomParams,
		status: 200,
		response: lazySchema(() => z.null().describe("No body: the connection becomes a WebSocket (101).")),
		events: [],
		errors: ["upgrade_required", "not_found"],
		mcp: false,
		examples: [
			{
				params: { videoId: EX_VIDEO.id },
				headers: { Upgrade: "websocket" },
				response: { status: 200, body: null },
			},
		],
	},
	{
		id: "rooms.team",
		method: "GET",
		path: "/rooms/team",
		scope: "events:read",
		access: "refused",
		summary: "Open the team's live change socket",
		description:
			"A WebSocket (send Upgrade: websocket; the answer is 101 Switching Protocols, not 200) carrying change signals for the whole team (uploads, processing, folder edits) so the web app's lists refresh. It is team-wide and unfiltered, so folder- or kind-limited keys can't open it. Agents should use GET /events or GET /events/stream instead.",
		status: 200,
		response: lazySchema(() => z.null().describe("No body: the connection becomes a WebSocket (101).")),
		events: [],
		errors: ["upgrade_required", "outside_key_constraints"],
		mcp: false,
		examples: [{ headers: { Upgrade: "websocket" }, response: { status: 200, body: null } }],
	},
] as const satisfies readonly Operation[];

type PlatformOperation = (typeof PLATFORM_OPERATIONS)[number];

/** The parsed query of a platform operation, for typing `parseQuery(c, operationQuery(id))` in the Worker. */
export type PlatformQuery<Id extends PlatformOperation["id"]> = z.output<
	Extract<PlatformOperation, { id: Id; query: z.ZodType }>["query"]
>;
