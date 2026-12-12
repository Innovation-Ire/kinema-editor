-- Built-in sign-in (AUTH_MODE=builtin) on Better Auth (worker/signin/).
-- Better Auth's user model is the existing `users` table (two new columns
-- it needs); sessions, accounts (where the password hash lives) and
-- verifications are its own tables. Invites and the one-time setup claim
-- are Kinema's. Unused in Access mode. Additive only.

-- Better Auth's user fields. Existing rows: not verified (no email is ever
-- sent), last updated when created.
ALTER TABLE `users` ADD `email_verified` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `users` ADD `updated_at` integer;
--> statement-breakpoint
UPDATE `users` SET `updated_at` = `created_at`;
--> statement-breakpoint
-- Browser sessions (Better Auth). The cookie carries `token`, signed.
CREATE TABLE `sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`expires_at` integer NOT NULL,
	`token` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`ip_address` text,
	`user_agent` text,
	`user_id` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sessions_token_idx` ON `sessions` (`token`);
--> statement-breakpoint
CREATE INDEX `sessions_user_idx` ON `sessions` (`user_id`);
--> statement-breakpoint
-- Sign-in methods (Better Auth). Email + password is provider_id 'credential',
-- with the password hash (scrypt) in `password`.
CREATE TABLE `accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`account_id` text NOT NULL,
	`provider_id` text NOT NULL,
	`user_id` text NOT NULL,
	`access_token` text,
	`refresh_token` text,
	`id_token` text,
	`access_token_expires_at` integer,
	`refresh_token_expires_at` integer,
	`scope` text,
	`password` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `accounts_user_idx` ON `accounts` (`user_id`);
--> statement-breakpoint
-- One-time values (Better Auth). Kinema turns on nothing that writes here
-- today; the table is part of Better Auth's core schema.
CREATE TABLE `verifications` (
	`id` text PRIMARY KEY NOT NULL,
	`identifier` text NOT NULL,
	`value` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `verifications_identifier_idx` ON `verifications` (`identifier`);
--> statement-breakpoint
-- Invite links: single use, expiring, optionally pinned to one email. Only
-- the SHA-256 of the link's token is stored. claim_id is written by the
-- accept that won, so a concurrent second accept creates nothing.
CREATE TABLE `invites` (
	`id` text PRIMARY KEY NOT NULL,
	`token_hash` text NOT NULL,
	`email` text,
	`role` text NOT NULL,
	`created_by_user_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`accepted_at` integer,
	`accepted_by_user_id` text,
	`claim_id` text,
	`revoked_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `invites_token_hash_idx` ON `invites` (`token_hash`);
--> statement-breakpoint
CREATE INDEX `invites_pending_idx` ON `invites` (`accepted_at`, `revoked_at`, `expires_at`);
--> statement-breakpoint
-- The first owner's claim with SETUP_TOKEN. At most one row ever (id = 1):
-- once it exists, setup is closed for good, whatever the secret says.
CREATE TABLE `setup_claims` (
	`id` integer PRIMARY KEY NOT NULL CHECK (`id` = 1),
	`claim_id` text NOT NULL,
	`email` text NOT NULL,
	`claimed_at` integer NOT NULL
);
