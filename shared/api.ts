// Public API contract, platform half: API keys, scopes, whoami, events,
// outgoing webhooks, the audit log and /batch. Entities and the media
// resources are in shared/contract.ts; shared/operations.ts maps every
// endpoint to the one scope it needs, and the Worker enforces that map.
//
// Auth for the API: `Authorization: Bearer knm_…` (an API key), sent to the
// API host (the API_ORIGIN var; not behind Cloudflare Access). The
// same routes as the web app, under /api. The MCP server is at /mcp on the
// same host, with the same key.

import { z } from "zod";
import { userSchema, userSummarySchema, VIDEO_KINDS } from "./contract.ts";
import { lazySchema } from "./lazy.ts";

// ---------------------------------------------------------------------------
// Scopes. One scope per kind of capability; an endpoint needs exactly one
// (or, for bodies that do several things, one per thing it does).

export const SCOPES = [
	"team:read", // the team, its members
	"team:write", // rename the team (the key's user must be an admin)
	"members:write", // change member roles and remove members (the key's user must be an admin)
	"folders:read", // list and read folders and trees, search
	"folders:write", // create, rename, move folders
	"folders:delete", // delete folders (and everything in them)
	"videos:read", // read videos, versions, variants, links, files, upload progress
	"videos:write", // create videos, versions and variants, rename, review status, pick, move, link
	"videos:delete", // delete videos
	"uploads:write", // start, sign, complete and abort uploads; PUT uploads; imports from a URL
	"media:read", // playback sessions, frames, storyboards, transcripts
	"media:download", // signed URLs for the original and review-copy files
	"media:process", // re-encode (4K) and retry processing; costs money
	"comments:read",
	"comments:write", // post, reply, edit own comments
	"comments:resolve", // resolve and reopen
	"comments:delete", // delete own comments (any comment if the key's user is an admin)
	"events:read", // event log polling and the live event stream
	"webhooks:manage", // outgoing webhook subscriptions and their deliveries
	"keys:manage", // create, edit, rotate and revoke API keys (never beyond this key's own scopes)
	"audit:read", // the audit log (the key's user must be an admin)
	"selects:read", // selects (named ranges of videos), stringouts and their timeline exports
	"selects:write", // mark and edit selects; create, edit and reorder stringouts
	"selects:delete", // delete selects and stringouts
	"collections:read", // collections and their videos (always through the caller's own visibility)
	"collections:write", // create, edit and delete collections; add and remove videos
	"views:write", // record watch progress (seen-by) and mark videos reviewed
	"notifications:read", // your notifications inbox and notification settings
	"notifications:write", // mark notifications read, change your notification settings
	"storage:manage", // storage classes, checksum verification, the lifecycle policy (admin only)
	"media:export", // export clips of a range (review MP4 or original with byte-range hints)
	"timeline:write", // import an OTIO/EDL timeline to set a cut's links
	"qc:run", // re-run a video's quality checks (costs container time); reading QC results needs videos:read
	"qc:manage", // change the team's QC profile (thresholds; the key's user must be an admin)
] as const;
export type Scope = (typeof SCOPES)[number];

/** Read-only scopes: a key with only these can never change anything. */
export const READ_SCOPES = [
	"team:read",
	"folders:read",
	"videos:read",
	"media:read",
	"comments:read",
	"events:read",
	"selects:read",
	"collections:read",
	"notifications:read",
] as const satisfies readonly Scope[];

/** Named presets offered by the UI and CLI. Pure sugar: keys store the expanded list. */
export const SCOPE_PRESETS = {
	"read-only": [...READ_SCOPES],
	reviewer: [
		...READ_SCOPES,
		"comments:write",
		"comments:resolve",
		"selects:write",
		"collections:write",
		"views:write",
		"notifications:write",
	],
	uploader: [
		...READ_SCOPES,
		"folders:write",
		"videos:write",
		"uploads:write",
		"notifications:write",
		"timeline:write",
	],
	editor: [
		...READ_SCOPES,
		"folders:write",
		"videos:write",
		"uploads:write",
		"media:download",
		"comments:write",
		"comments:resolve",
		"comments:delete",
		"selects:write",
		"selects:delete",
		"collections:write",
		"views:write",
		"notifications:write",
		"media:export",
		"timeline:write",
		"qc:run",
	],
	full: [...SCOPES],
} as const satisfies Record<string, readonly Scope[]>;
export type ScopePreset = keyof typeof SCOPE_PRESETS;

// ---------------------------------------------------------------------------
// API keys.
//
// A key acts as the user who created it. What it may do is the intersection
// of (a) its scopes, (b) that user's current role (a viewer's key can't
// write, whatever its scopes say; a removed or demoted user's key shrinks
// with them), and (c) its constraints. Keys are Better Auth's api-key plugin:
// secrets are shown once, stored as SHA-256, and start with `knm_` so secret
// scanners can find them. Keys made before 0014 (`knm_<keyId>_<secret>`) still work.

export const apiKeyConstraintsSchema = lazySchema(() =>
	z
		.object({
			folderIds: z
				.array(z.string())
				.nullable()
				.describe("Only these folders and everything under them. null = the whole team."),
			videoKinds: z
				.array(z.enum(VIDEO_KINDS))
				.nullable()
				.describe("Only videos of these kinds. null = both."),
			allowedIps: z
				.array(z.string())
				.nullable()
				.describe("Only requests from these IPv4/IPv6 CIDRs. null = anywhere."),
			rateLimitPerMinute: z
				.number()
				.int()
				.nullable()
				.describe("Requests per minute (the server caps it at 600). null = the default, 300."),
		})
		.meta({ id: "ApiKeyConstraints" }),
);
export type ApiKeyConstraints = z.infer<typeof apiKeyConstraintsSchema>;

export const apiKeySchema = lazySchema(() =>
	z
		.object({
			id: z.string().describe("The key's id; safe to show. Not part of the secret."),
			name: z.string(),
			hint: z.string().describe("The start of the secret (knm_ and 8 characters), to tell keys apart."),
			scopes: z.array(z.enum(SCOPES)),
			constraints: apiKeyConstraintsSchema,
			owner: userSummarySchema,
			createdByKeyId: z.string().nullable().describe("The key that created this one, if any."),
			createdAt: z.number().int(),
			expiresAt: z.number().int().nullable(),
			lastUsedAt: z.number().int().nullable(),
			revokedAt: z.number().int().nullable(),
		})
		.meta({ id: "ApiKey" }),
);
export type ApiKey = z.infer<typeof apiKeySchema>;

const folderIdsLimit = lazySchema(() => z.array(z.string().min(1)).min(1).max(50));
const kindsLimit = lazySchema(() => z.array(z.enum(VIDEO_KINDS)).min(1));
const ipsLimit = lazySchema(() => z.array(z.string().min(3).max(64)).min(1).max(50));
const rateLimit = lazySchema(() => z.number().int().min(1).max(600));

export const createApiKeyBody = lazySchema(() =>
	z.object({
		name: z.string().trim().min(1).max(100).describe("A label, e.g. the agent or machine using it."),
		scopes: z
			.array(z.enum(SCOPES))
			.optional()
			.describe("Scopes to grant, each no broader than your own. Give scopes, a preset, or both."),
		preset: z
			.enum(Object.keys(SCOPE_PRESETS) as [ScopePreset, ...ScopePreset[]])
			.optional()
			.describe("read-only, reviewer, uploader, editor or full."),
		constraints: z
			.object({
				folderIds: folderIdsLimit.nullable().default(null),
				videoKinds: kindsLimit.nullable().default(null),
				allowedIps: ipsLimit.nullable().default(null),
				rateLimitPerMinute: rateLimit.nullable().default(null),
			})
			.default({ folderIds: null, videoKinds: null, allowedIps: null, rateLimitPerMinute: null })
			.describe(
				"Limits; null means none. A key created by a key inherits that key's limits and can't widen them.",
			),
		expiresInDays: z
			.number()
			.int()
			.min(1)
			.max(3650)
			.nullable()
			.default(90)
			.describe("Lifetime in days, 1 to 3650. Default 90; null never expires."),
	}),
);

/**
 * Scopes and constraints may only narrow, never widen, an existing key. No
 * defaults anywhere: a field left out of a PATCH must stay absent (unchanged),
 * not parse as null, which means "no limit" and would widen the key.
 */
export const updateApiKeyBody = lazySchema(() =>
	z.object({
		name: z.string().trim().min(1).max(100).optional().describe("New label."),
		scopes: z
			.array(z.enum(SCOPES))
			.min(1)
			.optional()
			.describe("New scopes. Can only remove scopes, never add."),
		constraints: z
			.object({
				folderIds: folderIdsLimit.nullable().optional(),
				videoKinds: kindsLimit.nullable().optional(),
				allowedIps: ipsLimit.nullable().optional(),
				rateLimitPerMinute: rateLimit.nullable().optional(),
			})
			.optional()
			.describe("New constraints; send only those to change. Can only narrow them."),
		expiresAt: z
			.number()
			.int()
			.positive()
			.nullable()
			.optional()
			.describe("New expiry, epoch milliseconds. Can only be brought forward."),
	}),
);

/** The only time the secret is returned. */
export const apiKeySecretSchema = lazySchema(() => z.object({ key: apiKeySchema, secret: z.string() }));
export type ApiKeySecretResponse = z.infer<typeof apiKeySecretSchema>;

// ---------------------------------------------------------------------------
// Who is calling: a signed-in user (Cloudflare Access or built-in sign-in), or
// an API key acting as one.

export const whoAmISchema = lazySchema(() =>
	z
		.object({
			user: userSchema,
			team: z.object({ id: z.string(), name: z.string(), slug: z.string() }),
			via: z
				.enum(["access", "session", "api_key"])
				.describe("access: Cloudflare Access; session: Kinema's built-in sign-in; api_key: a bearer key."),
			key: apiKeySchema.nullable(),
			effectiveScopes: z
				.array(z.enum(SCOPES))
				.describe("What this caller can do right now: the key's scopes narrowed by its user's role."),
			constraints: apiKeyConstraintsSchema.nullable(),
		})
		.meta({ id: "WhoAmI" }),
);
export type WhoAmIResponse = z.infer<typeof whoAmISchema>;

// ---------------------------------------------------------------------------
// Events: an append-only log of everything that changed. Polled with a cursor,
// streamed live over SSE, and delivered to webhook subscriptions. A key only
// sees events inside its scopes and folder constraints.
//
// The list below is the union of every operation's `events` in
// shared/operations.ts plus the SYSTEM_EVENT_TYPES the Worker emits on its
// own; apps/worker/test/registry.test.ts fails if they differ.

export const SYSTEM_EVENT_TYPES = [
	"video.upload.completed", // data.role: source | proxy (also after a PUT upload or an import)
	"video.processing", // Mux started encoding
	"video.ready", // playable
	"video.failed",
	"video.reprocess.completed", // a 4K re-encode swapped in
	"video.indexed", // searchable by picture and speech (data.index: MediaIndex, status ready or partial)
	"notification.created", // a notification for one user (data.notification, data.recipientId); only that user sees it
	"file.checksum.mismatch", // a re-hash of a stored file didn't match its sha256 (data.file, data.expected, data.actual)
	"clip.ready", // an exported clip finished (data.clip; fetch the URL with GET /clips/:clipId)
	"video.qc.completed", // a QC run finished (data.qc.run; data.qc.badge unless it failed); GET /videos/:id/qc for the report
	"member.joined", // built-in sign-in: someone accepted an invite or claimed setup (data.member, data.via: invite | setup)
] as const;

export const EVENT_TYPES = [
	"team.updated",
	"folder.created",
	"folder.updated", // renamed or moved
	"folder.deleted",
	"video.created", // a new video, or a new version (data.versionOf)
	"video.updated", // title, description, review status, move, links, variant name, thumbnail, version order
	"video.deleted",
	"video.variant.created",
	"video.variant.picked",
	"video.shot.updated", // a shot's tags or people changed (data.shot, data.previous)
	...SYSTEM_EVENT_TYPES,
	"comment.created",
	"comment.updated", // edited
	"comment.resolved",
	"comment.reopened",
	"comment.deleted",
	"comment.reaction.added", // data: commentId, emoji, count
	"comment.reaction.removed",
	"comment.attachment.added", // a file attached to an existing comment (data.attachment, data.comment); files posted with a comment ride on comment.created
	"comment.attachment.removed", // data.attachment, data.commentId
	"member.updated", // role changed
	"member.removed",
	"member.invite.created", // data.invite (never the link)
	"member.invite.revoked", // data.invite
	"select.created",
	"select.updated", // range, name, note, tags or colour
	"select.deleted", // data.stringoutIds: stringouts that lost items
	"stringout.created",
	"stringout.updated", // name, description, folder or items (data.stringout has no items; GET it)
	"stringout.deleted",
	"collection.created",
	"collection.updated", // name, description, folder, smart filter or members
	"collection.deleted",
	"key.created",
	"key.updated",
	"key.rotated",
	"key.revoked",
	"file.storage_class.changed", // data.file, data.previous.storageClass, data.via: api | lifecycle
	"clip.deleted", // an exported clip was deleted (data.clip as it was, without a URL)
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export const kinemaEventSchema = lazySchema(() =>
	z
		.object({
			id: z.number().int().describe("Monotonic; the cursor."),
			type: z.enum(EVENT_TYPES),
			createdAt: z.number().int(),
			teamId: z.string(),
			folderId: z
				.string()
				.nullable()
				.describe("The folder the change happened in (null for team-level events)."),
			videoId: z.string().nullable(),
			commentId: z.string().nullable(),
			actor: z
				.object({ user: userSummarySchema, keyId: z.string().nullable() })
				.nullable()
				.describe("Who did it; null for system events."),
			data: z
				.record(z.string(), z.unknown())
				.describe(
					"The resource after the change (folder, video, comment, member, key, team; absent for deletes), plus previous for updates and type-specific fields.",
				),
		})
		.meta({ id: "Event" }),
);
export type KinemaEvent = {
	id: number;
	type: EventType;
	createdAt: number;
	teamId: string;
	folderId: string | null;
	videoId: string | null;
	commentId: string | null;
	actor: { user: z.infer<typeof userSummarySchema>; keyId: string | null } | null;
	data: Record<string, unknown>;
};

/** GET /events: nextCursor is always set (the log is a tail you keep polling). */
export const eventListSchema = lazySchema(() =>
	z.object({
		data: z.array(kinemaEventSchema),
		nextCursor: z.string().describe("Pass as cursor (or after) next time. Always set: the log is a tail."),
	}),
);
export type EventListResponse = { data: KinemaEvent[]; nextCursor: string };

// ---------------------------------------------------------------------------
// Outgoing webhooks. Deliveries are POSTs with JSON `KinemaEvent`, signed like
// Stripe/Mux: header `Kinema-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "t.body">`.
// Retried with backoff for 24 hours; a subscription that fails for 3 days is disabled.

export const webhookSchema = lazySchema(() =>
	z
		.object({
			id: z.string(),
			url: z.string(),
			description: z.string().nullable(),
			eventTypes: z.array(z.enum(EVENT_TYPES)).nullable().describe("null = all."),
			folderIds: z
				.array(z.string())
				.nullable()
				.describe("Only events in these folders (and below); null = all."),
			enabled: z.boolean(),
			disabledReason: z.string().nullable(),
			owner: userSummarySchema,
			createdByKeyId: z.string().nullable(),
			createdAt: z.number().int(),
			lastDeliveryAt: z.number().int().nullable().describe("Last attempt, test deliveries included."),
			lastDeliveryStatus: z
				.number()
				.int()
				.nullable()
				.describe("HTTP status of the last attempt; null on a network error."),
		})
		.meta({ id: "Webhook" }),
);
export type Webhook = z.infer<typeof webhookSchema>;

export const createWebhookBody = lazySchema(() =>
	z.object({
		url: z.url({ protocol: /^https$/ }).describe("HTTPS URL that receives a POST with the event as JSON."),
		description: z.string().max(500).optional().describe("Optional note."),
		eventTypes: z
			.array(z.enum(EVENT_TYPES))
			.min(1)
			.nullable()
			.default(null)
			.describe("Only these event types; null or omitted for all."),
		folderIds: z
			.array(z.string().min(1))
			.min(1)
			.max(50)
			.nullable()
			.default(null)
			.describe("Only events in these folders and below; null or omitted for everything you can see."),
	}),
);

/**
 * Explicit, with no defaults: `createWebhookBody.partial()` would keep zod's
 * `.default(null)`, so `{ enabled: false }` would reset eventTypes and
 * folderIds to null and silently widen the subscription.
 */
export const updateWebhookBody = lazySchema(() =>
	z.object({
		url: z
			.url({ protocol: /^https$/ })
			.optional()
			.describe("New HTTPS URL."),
		description: z.string().max(500).optional().describe("New note."),
		eventTypes: z.array(z.enum(EVENT_TYPES)).min(1).nullable().optional().describe("null for all."),
		folderIds: z
			.array(z.string().min(1))
			.min(1)
			.max(50)
			.nullable()
			.optional()
			.describe("null for all you can see."),
		enabled: z
			.boolean()
			.optional()
			.describe("false pauses deliveries; true resumes (and re-enables one disabled after failures)."),
	}),
);

export const webhookDeliverySchema = lazySchema(() =>
	z
		.object({
			id: z.string(),
			webhookId: z.string(),
			eventId: z.number().int().describe("0 for test deliveries."),
			eventType: z.enum(EVENT_TYPES),
			test: z.boolean().describe("Sent by POST /webhooks/:id/test."),
			attempt: z.number().int(),
			status: z.number().int().nullable().describe("HTTP status; null on a network error."),
			error: z.string().nullable(),
			durationMs: z.number().int().nullable(),
			createdAt: z.number().int(),
			nextAttemptAt: z.number().int().nullable(),
		})
		.meta({ id: "WebhookDelivery" }),
);
export type WebhookDelivery = z.infer<typeof webhookDeliverySchema>;

export const webhookSecretSchema = lazySchema(() => z.object({ webhook: webhookSchema, secret: z.string() }));
export type WebhookSecretResponse = z.infer<typeof webhookSecretSchema>;

// ---------------------------------------------------------------------------
// Audit log: every write, by whom (user, and key if any), from where.

export const auditEntrySchema = lazySchema(() =>
	z
		.object({
			id: z.number().int(),
			createdAt: z.number().int(),
			actor: z.object({
				user: userSummarySchema,
				keyId: z.string().nullable(),
				keyName: z.string().nullable(),
			}),
			operation: z.string().describe('The operation id, e.g. "videos.update".'),
			method: z.string(),
			path: z.string(),
			status: z.number().int(),
			ip: z.string().nullable(),
			userAgent: z.string().nullable(),
			requestId: z.string().nullable(),
			targetIds: z.array(z.string()).describe("Resource ids from the path."),
		})
		.meta({ id: "AuditEntry" }),
);
export type AuditEntry = z.infer<typeof auditEntrySchema>;

// ---------------------------------------------------------------------------
// POST /batch: up to 50 sub-requests, run in order through the full API path
// (auth, scopes, constraints, audit, idempotency), as the caller.

export const MAX_BATCH_REQUESTS = 50;

export const batchBody = lazySchema(() =>
	z.object({
		requests: z
			.array(
				z.object({
					method: z.enum(["GET", "POST", "PATCH", "PUT", "DELETE"]),
					path: z
						.string()
						.min(2)
						.max(2000)
						.regex(/^\/[^?#]*(\?[^#]*)?$/, "A path relative to /api, e.g. /videos/abc?expand=links.")
						.describe("Relative to /api, query string allowed: /videos?folder=f1&limit=10."),
					body: z.unknown().optional().describe("JSON body for POST, PATCH and PUT."),
					ifMatch: z.string().optional().describe("Sent as If-Match."),
					idempotencyKey: z.string().min(1).max(255).optional().describe("Sent as Idempotency-Key."),
				}),
			)
			.min(1)
			.max(MAX_BATCH_REQUESTS)
			.describe(`1 to ${MAX_BATCH_REQUESTS} requests, run in order.`),
		stopOnError: z
			.boolean()
			.default(false)
			.describe("Stop at the first 4xx/5xx; the rest come back with status 0 and skipped true."),
	}),
);

export const batchResultSchema = lazySchema(() =>
	z.object({
		results: z.array(
			z.object({
				status: z.number().int().describe("HTTP status of the sub-request; 0 when skipped."),
				skipped: z.boolean(),
				etag: z.string().nullable(),
				body: z.unknown().describe("The sub-request's JSON response (an error object on failure)."),
			}),
		),
	}),
);
export type BatchResponse = z.infer<typeof batchResultSchema>;

export const API_QUERY_KEYS = {
	keys: () => ["api-keys"] as const,
	webhooks: () => ["webhooks"] as const,
	deliveries: (webhookId: string) => ["webhook-deliveries", webhookId] as const,
	audit: (filters: string) => ["audit", filters] as const,
	transcript: (videoId: string) => ["transcript", videoId] as const,
} as const;
