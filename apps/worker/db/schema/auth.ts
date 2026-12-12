// D1 tables for Better Auth. Built-in sign-in (AUTH_MODE=builtin; migration
// 0013_builtin_auth.sql): Access mode never reads or writes those. API keys
// (`apikeys`, migration 0014) are Better Auth's in both modes.
//
// sessions, accounts, verifications and apikeys are Better Auth's own models
// (apps/worker/signin/better-auth.ts): keys are its field names, columns snake_case,
// dates as epoch milliseconds. Its user model is the existing `users` table
// (see authUsers there). invites and setupClaims are Kinema's glue
// (apps/worker/signin/routes.ts, apps/worker/api/invites.ts).

import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

/** Better Auth sessions. The (signed) cookie carries `token`. */
export const sessions = sqliteTable(
	"sessions",
	{
		id: text("id").primaryKey(),
		expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
		token: text("token").notNull(),
		createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
		updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
		ipAddress: text("ip_address"),
		userAgent: text("user_agent"),
		userId: text("user_id").notNull(),
	},
	(t) => [uniqueIndex("sessions_token_idx").on(t.token), index("sessions_user_idx").on(t.userId)],
);

/** Better Auth accounts. Email + password: providerId "credential", scrypt hash in `password`. */
export const accounts = sqliteTable(
	"accounts",
	{
		id: text("id").primaryKey(),
		accountId: text("account_id").notNull(),
		providerId: text("provider_id").notNull(),
		userId: text("user_id").notNull(),
		accessToken: text("access_token"),
		refreshToken: text("refresh_token"),
		idToken: text("id_token"),
		accessTokenExpiresAt: integer("access_token_expires_at", { mode: "timestamp_ms" }),
		refreshTokenExpiresAt: integer("refresh_token_expires_at", { mode: "timestamp_ms" }),
		scope: text("scope"),
		password: text("password"),
		createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
		updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
	},
	(t) => [index("accounts_user_idx").on(t.userId)],
);

/** Better Auth verification values (part of its core schema; unused by Kinema today). */
export const verifications = sqliteTable(
	"verifications",
	{
		id: text("id").primaryKey(),
		identifier: text("identifier").notNull(),
		value: text("value").notNull(),
		expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
		createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
		updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
	},
	(t) => [index("verifications_identifier_idx").on(t.identifier)],
);

/**
 * API keys: Better Auth's api-key plugin model (`apikey`, migration 0014), in
 * both sign-in modes. `key` is the plugin's SHA-256 of the secret
 * (base64url); `referenceId` is the owner's users.id. permissions and
 * metadata are JSON text the plugin writes itself, so they are plain text
 * columns here (a json column would encode them twice). How Kinema maps its
 * scopes and limits onto these fields: apps/worker/api/key-store.ts.
 */
export const apiKeys = sqliteTable(
	"apikeys",
	{
		id: text("id").primaryKey(),
		configId: text("config_id").notNull().default("default"),
		name: text("name"),
		start: text("start"),
		referenceId: text("reference_id").notNull(),
		prefix: text("prefix"),
		key: text("key").notNull(),
		refillInterval: integer("refill_interval"),
		refillAmount: integer("refill_amount"),
		lastRefillAt: integer("last_refill_at", { mode: "timestamp_ms" }),
		enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
		rateLimitEnabled: integer("rate_limit_enabled", { mode: "boolean" }).notNull().default(true),
		rateLimitTimeWindow: integer("rate_limit_time_window"),
		rateLimitMax: integer("rate_limit_max"),
		requestCount: integer("request_count").notNull().default(0),
		remaining: integer("remaining"),
		lastRequest: integer("last_request", { mode: "timestamp_ms" }),
		expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
		createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
		updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
		permissions: text("permissions"),
		metadata: text("metadata"),
	},
	(t) => [uniqueIndex("apikeys_key_idx").on(t.key), index("apikeys_reference_idx").on(t.referenceId)],
);

/** Invite links. Only the SHA-256 (hex) of the link's token is stored. */
export const invites = sqliteTable(
	"invites",
	{
		id: text("id").primaryKey(),
		tokenHash: text("token_hash").notNull(),
		/** Pinned email (lowercased): only that address can accept. null = anyone with the link. */
		email: text("email"),
		role: text("role", { enum: ["admin", "member", "viewer"] }).notNull(),
		createdByUserId: text("created_by_user_id").notNull(),
		createdAt: integer("created_at").notNull(),
		expiresAt: integer("expires_at").notNull(),
		acceptedAt: integer("accepted_at"),
		acceptedByUserId: text("accepted_by_user_id"),
		/** Written by the accept that won the invite (apps/worker/signin/routes.ts). */
		claimId: text("claim_id"),
		revokedAt: integer("revoked_at"),
	},
	(t) => [
		uniqueIndex("invites_token_hash_idx").on(t.tokenHash),
		index("invites_pending_idx").on(t.acceptedAt, t.revokedAt, t.expiresAt),
	],
);

/** The first owner's SETUP_TOKEN claim: at most one row, ever (id = 1). */
export const setupClaims = sqliteTable("setup_claims", {
	id: integer("id").primaryKey(),
	claimId: text("claim_id").notNull(),
	email: text("email").notNull(),
	claimedAt: integer("claimed_at").notNull(),
});
