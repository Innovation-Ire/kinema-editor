// The host bundle imports the real Worker (vite.host.config.ts aliases
// `kinema-worker/` to ../worker/ and `kinema-shared/` to ../../shared/). The
// Worker is type-checked by the repo's own tsconfig.worker.json, against the
// Workers runtime types; apps/desktop/ only declares the surface it calls.

declare module "kinema-worker/index.ts" {
	const handler: {
		fetch(request: Request, env: unknown, ctx: unknown): Response | Promise<Response>;
		queue(batch: unknown, env: unknown, ctx: unknown): Promise<void>;
		scheduled(controller: unknown, env: unknown, ctx: unknown): Promise<void>;
	};
	export default handler;
}

declare module "kinema-worker/signin/better-auth.ts" {
	export function createAuth(env: unknown, request: Request, db: unknown): unknown;
}

declare module "kinema-worker/api/key-store.ts" {
	type Key = { id: string; revokedAt: number | null };
	export function loadKey(db: unknown, id: string): Promise<Key | null>;
	export function updateKey(auth: unknown, key: Key, changes: { revokedAt: number }): Promise<Key>;
	export function issueKey(
		auth: unknown,
		key: {
			userId: string;
			name: string;
			scopes: readonly string[];
			constraints: { folderIds: null; videoKinds: null; allowedIps: null; rateLimitPerMinute: number };
			createdByKeyId: null;
			expiresInSeconds: null;
		},
	): Promise<{ row: Key; secret: string }>;
}

declare module "kinema-worker/auth.ts" {
	export function upsertUser(
		db: unknown,
		env: unknown,
		email: string,
	): Promise<{ id: string; email: string; role: string }>;
}

declare module "kinema-worker/bootstrap.ts" {
	export function ensureDefaultTeam(db: unknown): Promise<void>;
}

declare module "kinema-worker/db/client.ts" {
	export function getDb(env: unknown): unknown;
}

declare module "kinema-shared/api.ts" {
	export const SCOPES: readonly string[];
}

/** Every migrations/*.sql as [name, sql], sorted; inlined at build time. */
declare module "virtual:kinema-migrations" {
	const migrations: [name: string, sql: string][];
	export default migrations;
}

/** wrangler.jsonc, parsed at build time. */
declare module "virtual:kinema-wrangler" {
	const config: import("./env.ts").WranglerConfig;
	export default config;
}
