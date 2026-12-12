// Idempotency-Key for writes: every POST, PATCH and PUT whose registry entry
// doesn't opt out (`idempotent: false`, for streamed file bodies). Per
// principal (the API key, or the user for Access requests) and key, for 24 hours:
// - first request: a placeholder row (status 0) is claimed, the request runs,
//   and its status and JSON body are stored. A 5xx is not stored, so a retry
//   runs again.
// - same key, same request (method, path, query and body hash): the stored
//   response is replayed with `Idempotent-Replayed: true`.
// - same key, different request, or the first one still running: 409
//   idempotency_conflict.
import { and, eq, lt } from "drizzle-orm";
import { createMiddleware } from "hono/factory";
import { acceptsIdempotencyKey } from "#shared/operations.ts";
import type { Db } from "../db/client.ts";
import { idempotencyKeys } from "../db/schema.ts";
import { type AppEnv, apiError } from "../http.ts";
import { matchOperation } from "./enforce.ts";
import { sha256, toHex } from "./key-secret.ts";

export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
/** A placeholder older than this belongs to a request that died; a retry may take it over. */
const IN_FLIGHT_TIMEOUT_MS = 5 * 60 * 1000;
const IN_FLIGHT = 0;
const MAX_KEY_LENGTH = 255;

/** Delete replay rows older than 24 hours. For the scheduled job. Returns how many went. */
export async function purgeExpiredIdempotencyKeys(db: Db, now = Date.now()): Promise<number> {
	const removed = await db
		.delete(idempotencyKeys)
		.where(lt(idempotencyKeys.createdAt, now - IDEMPOTENCY_TTL_MS))
		.returning({ key: idempotencyKeys.key });
	return removed.length;
}

function conflict(message: string): never {
	apiError(409, "idempotency_conflict", message);
}

export const idempotency = createMiddleware<AppEnv>(async (c, next) => {
	const idempotencyKey = c.req.header("idempotency-key")?.trim();
	if (!idempotencyKey) {
		await next();
		return;
	}
	const match = matchOperation(c.req.method, c.req.path);
	if (!match || !acceptsIdempotencyKey(match.op)) {
		await next();
		return;
	}
	if (idempotencyKey.length > MAX_KEY_LENGTH) {
		apiError(400, "invalid_idempotency_key", `Idempotency-Key must be at most ${MAX_KEY_LENGTH} characters.`);
	}
	const db = c.var.db;
	const principal = c.var.principal;
	const owner = principal.key ? principal.key.id : `user:${principal.user.id}`;
	const url = new URL(c.req.url);
	const body = await c.req.text();
	const requestHash = toHex(await sha256(`${c.req.method}\n${url.pathname}${url.search}\n${body}`));
	const now = Date.now();
	const where = and(eq(idempotencyKeys.principal, owner), eq(idempotencyKeys.key, idempotencyKey));

	const claimed = await db
		.insert(idempotencyKeys)
		.values({
			principal: owner,
			key: idempotencyKey,
			requestHash,
			status: IN_FLIGHT,
			responseBody: "",
			createdAt: now,
		})
		.onConflictDoNothing()
		.returning({ key: idempotencyKeys.key });
	if (claimed.length === 0) {
		const existing = await db.select().from(idempotencyKeys).where(where).get();
		if (!existing) conflict("A request with this Idempotency-Key just finished. Retry it.");
		const expired = existing.createdAt < now - IDEMPOTENCY_TTL_MS;
		const abandoned = existing.status === IN_FLIGHT && existing.createdAt < now - IN_FLIGHT_TIMEOUT_MS;
		if (expired || abandoned) {
			// Take the row over, compare-and-set on its old timestamp so only one retry wins.
			const taken = await db
				.update(idempotencyKeys)
				.set({ requestHash, status: IN_FLIGHT, responseBody: "", createdAt: now })
				.where(and(where, eq(idempotencyKeys.createdAt, existing.createdAt)))
				.returning({ key: idempotencyKeys.key });
			if (taken.length === 0) conflict("A request with this Idempotency-Key is still in progress.");
		} else if (existing.requestHash !== requestHash) {
			conflict("This Idempotency-Key was already used for a different request.");
		} else if (existing.status === IN_FLIGHT) {
			conflict("A request with this Idempotency-Key is still in progress.");
		} else {
			return new Response(existing.responseBody, {
				status: existing.status,
				headers: {
					"Content-Type": "application/json",
					"Idempotent-Replayed": "true",
					"Kinema-Request-Id": c.var.requestId,
				},
			});
		}
	}

	try {
		await next();
	} catch (error) {
		await db.delete(idempotencyKeys).where(where);
		throw error;
	}
	const status = c.res.status;
	if (status >= 500) {
		await db.delete(idempotencyKeys).where(where);
		return;
	}
	const responseBody = await c.res.clone().text();
	await db.update(idempotencyKeys).set({ status, responseBody }).where(where);
});
