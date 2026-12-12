// Audit log: one row per non-GET /api request by an authenticated caller
// (Access users and API keys alike), written after the response. Never
// bodies; the path without its query string; resource ids from the path; the
// request id, so a batch's sub-requests (<batch id>.<index>) can be traced.
// GET /api/audit lists it for admins.
import { and, desc, eq, gte, inArray, lt, type SQL, sql } from "drizzle-orm";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import type { AuditEntry } from "#shared/api.ts";
import type { ListResponse } from "#shared/contract.ts";
import type { PlatformQuery } from "#shared/operations/platform.ts";
import { apiKeys } from "../db/schema/auth.ts";
import { auditLog } from "../db/schema.ts";
import { type AppEnv, apiError } from "../http.ts";
import { afterResponse, chunk, requireAdmin } from "./access.ts";
import { decodeCursor, encodeCursor, operationQuery, parseQuery } from "./conventions.ts";
import { matchOperation } from "./enforce.ts";
import { loadUsersById, toUserSummary } from "./mappers.ts";

const UNAUDITED_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
/** Path parameters that aren't resource ids. */
const NON_ID_PARAMS = new Set(["role", "slug", "emoji"]);
const MAX_USER_AGENT = 512;
/** Player heartbeats (every ~10 s per viewer) are telemetry, not changes worth auditing. */
const UNAUDITED_OPERATIONS = new Set(["views.record"]);

export const auditWrites = createMiddleware<AppEnv>(async (c, next) => {
	await next();
	if (UNAUDITED_METHODS.has(c.req.method)) return;
	const principal = c.var.principal;
	if (!principal) return; // authentication failed; there is no one to attribute it to
	const match = matchOperation(c.req.method, c.req.path);
	if (match && UNAUDITED_OPERATIONS.has(match.op.id)) return;
	const params = match?.params ?? {};
	const targetIds = Object.entries(params)
		.filter(([name]) => !NON_ID_PARAMS.has(name))
		.map(([, value]) => value);
	afterResponse(
		c,
		c.var.db.insert(auditLog).values({
			// The team is implicit: the oldest team, as in apps/worker/bootstrap.ts currentTeam.
			teamId: sql`(select id from teams order by created_at, id limit 1)`,
			createdAt: Date.now(),
			userId: principal.user.id,
			keyId: principal.key?.id ?? null,
			operation: match?.op.id ?? "unknown",
			method: c.req.method,
			path: c.req.path,
			status: c.res.status,
			ip: c.req.header("cf-connecting-ip")?.trim() || null,
			userAgent: c.req.header("user-agent")?.slice(0, MAX_USER_AGENT) ?? null,
			requestId: c.var.requestId ?? null,
			targetIds,
		}),
	);
});

export const auditRoutes = new Hono<AppEnv>();

/** The id a cursor continues before (entries are newest first). */
function cursorBefore(cursor: string | undefined): number | null {
	const value = decodeCursor(cursor);
	if (!value) return null;
	const before = value.before;
	if (typeof before !== "number" || !Number.isSafeInteger(before)) {
		apiError(400, "invalid_cursor", "The cursor is not one this API returned.");
	}
	return before;
}

// GET /api/audit?cursor=&limit=&keyId=&userId=&operation=&target=&since=&until= -> { data, nextCursor } (newest first)
auditRoutes.get("/audit", async (c) => {
	requireAdmin(c.get("user"));
	const db = c.get("db");
	const query = parseQuery(c, operationQuery("audit.list")) as PlatformQuery<"audit.list">;
	const conditions: SQL[] = [];
	const before = cursorBefore(query.cursor);
	if (before !== null) conditions.push(lt(auditLog.id, before));
	if (query.keyId) conditions.push(eq(auditLog.keyId, query.keyId));
	if (query.userId) conditions.push(eq(auditLog.userId, query.userId));
	if (query.operation) conditions.push(eq(auditLog.operation, query.operation));
	if (query.target) {
		conditions.push(
			sql`exists (select 1 from json_each(${auditLog.targetIds}) where value = ${query.target})`,
		);
	}
	if (query.since !== undefined) conditions.push(gte(auditLog.createdAt, query.since));
	if (query.until !== undefined) conditions.push(lt(auditLog.createdAt, query.until));

	const rows = await db
		.select()
		.from(auditLog)
		.where(and(...conditions))
		.orderBy(desc(auditLog.id))
		.limit(query.limit + 1);
	const page = rows.slice(0, query.limit);

	const usersById = await loadUsersById(
		db,
		page.map((r) => r.userId),
	);
	const keyIds = [...new Set(page.map((r) => r.keyId).filter((id): id is string => !!id))];
	const keyNames = new Map<string, string>();
	for (const part of chunk(keyIds)) {
		const keys = await db
			.select({ id: apiKeys.id, name: apiKeys.name })
			.from(apiKeys)
			.where(inArray(apiKeys.id, part));
		for (const key of keys) keyNames.set(key.id, key.name ?? "");
	}

	const data = page.map(
		(row): AuditEntry => ({
			id: row.id,
			createdAt: row.createdAt,
			actor: {
				user: toUserSummary(usersById.get(row.userId)),
				keyId: row.keyId,
				keyName: row.keyId ? (keyNames.get(row.keyId) ?? null) : null,
			},
			operation: row.operation,
			method: row.method,
			path: row.path,
			status: row.status,
			ip: row.ip,
			userAgent: row.userAgent,
			requestId: row.requestId,
			targetIds: row.targetIds,
		}),
	);
	const last = page.at(-1);
	const nextCursor = rows.length > query.limit && last ? encodeCursor({ before: last.id }) : null;
	return c.json<ListResponse<AuditEntry>>({ data, nextCursor });
});
