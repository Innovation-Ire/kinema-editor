// Managing API keys (no escalation, visibility, rotation, self-revocation),
// Idempotency-Key replays, and the audit log.
import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { ApiKey, ApiKeySecretResponse, AuditEntry } from "#shared/api.ts";
import type { Folder, ListResponse } from "#shared/contract.ts";
import { purgeExpiredIdempotencyKeys } from "../api/idempotency.ts";
import { getDb } from "../db/client.ts";
import { auditLog, events, idempotencyKeys } from "../db/schema.ts";
import {
	ADMIN,
	call,
	createFolder,
	json,
	MEMBER,
	resetTables,
	seedFolder,
	setup,
	userId,
	VIEWER,
} from "./api-helpers.ts";

type KeyList = ListResponse<ApiKey>;
type AuditList = ListResponse<AuditEntry>;

const API_HOST = "kinema-api.test";

beforeEach(resetTables);

async function createKey(body: Record<string, unknown> = {}, as = ADMIN): Promise<ApiKeySecretResponse> {
	return json<ApiKeySecretResponse>(
		"/api/keys",
		{
			method: "POST",
			as,
			body: { name: "test", preset: "full", ...body },
		},
		201,
	);
}

type KeyCall = { method?: string; body?: unknown; headers?: Record<string, string> };

function withKey(secret: string, path: string, options: KeyCall = {}) {
	return call(path, {
		...options,
		host: API_HOST,
		headers: { authorization: `Bearer ${secret}`, ...options.headers },
	});
}

async function errorCode(res: Response): Promise<string> {
	return ((await res.json()) as { error: { code: string } }).error.code;
}

describe("creating keys", () => {
	it("expands presets, merges scopes, and defaults to a 90-day expiry", async () => {
		await setup();
		const { key } = await createKey({ preset: "reviewer", scopes: ["media:download"] });
		expect(key.scopes).toEqual([
			"team:read",
			"folders:read",
			"videos:read",
			"media:read",
			"media:download",
			"comments:read",
			"comments:write",
			"comments:resolve",
			"events:read",
			"selects:read",
			"selects:write",
			"collections:read",
			"collections:write",
			"views:write",
			"notifications:read",
			"notifications:write",
		]);
		expect(key.createdByKeyId).toBeNull();
		expect(key.owner.email).toBe(ADMIN);
		expect(key.expiresAt).toBeGreaterThan(Date.now() + 89 * 86_400_000);
		const none = await call("/api/keys", { method: "POST", body: { name: "nothing" } });
		expect(none.status).toBe(400);
	});

	it("caps a signed-in user at their role's scopes", async () => {
		await setup();
		const res = await call("/api/keys", {
			as: VIEWER,
			method: "POST",
			body: { name: "x", preset: "editor" },
		});
		expect(res.status).toBe(403);
		expect(await errorCode(res)).toBe("insufficient_scope");
		const ok = await createKey({ preset: "read-only" }, VIEWER);
		expect(ok.key.owner.email).toBe(VIEWER);
	});

	it("refuses folders that don't exist", async () => {
		await setup();
		const res = await call("/api/keys", {
			method: "POST",
			body: { name: "x", preset: "full", constraints: { folderIds: ["missing"] } },
		});
		expect(res.status).toBe(400);
	});

	it("records key.created, key.updated (with previous), key.rotated and key.revoked events", async () => {
		const { team } = await setup();
		const { key, secret } = await createKey({ preset: "read-only" });
		await json(`/api/keys/${key.id}`, { method: "PATCH", body: { name: "renamed" } });
		// Rotating issues a new key (new id) and revokes the old one.
		const rotated = await json<ApiKeySecretResponse>(`/api/keys/${key.id}/rotate`, { method: "POST" });
		expect(rotated.key.id).not.toBe(key.id);
		await json(`/api/keys/${rotated.key.id}`, { method: "DELETE" });
		const rows = (await getDb(env).select().from(events)).filter((r) => r.type.startsWith("key."));
		expect(rows.map((r) => [r.type, (r.data.key as ApiKey).id, r.teamId])).toEqual([
			["key.created", key.id, team.id],
			["key.updated", key.id, team.id],
			["key.rotated", rotated.key.id, team.id],
			["key.revoked", rotated.key.id, team.id],
		]);
		const rotatedEvent = rows[2]?.data as { key: ApiKey; previous: ApiKey };
		expect(rotatedEvent.previous).toMatchObject({ id: key.id, revokedAt: expect.any(Number) });
		const updated = rows[1]?.data as { key: ApiKey; previous: ApiKey };
		expect(updated.key.name).toBe("renamed");
		expect(updated.previous.name).toBe("test");
		// Secrets never go into events (the hint, knm_ and 8 characters, does).
		expect(JSON.stringify(rows)).not.toContain(secret.slice(12));
		expect(JSON.stringify(rows)).not.toContain(rotated.secret.slice(12));
	});

	it("lists newest first with paging", async () => {
		await setup();
		const ids: string[] = [];
		for (let i = 0; i < 3; i++) {
			ids.push((await createKey({ name: `k${i}` })).key.id);
			await new Promise((r) => setTimeout(r, 2));
		}
		const first = await json<KeyList>("/api/keys?limit=2");
		expect(first.data.map((k) => k.id)).toEqual([ids[2], ids[1]]);
		const second = await json<KeyList>(`/api/keys?limit=2&cursor=${first.nextCursor}`);
		expect(second).toMatchObject({ data: [{ id: ids[0] }], nextCursor: null });
	});
});

describe("no escalation through a key", () => {
	async function narrowParent() {
		const { team } = await setup();
		const a = { id: await seedFolder(team.id, "A") };
		const a1 = { id: await seedFolder(team.id, "A1", a.id) };
		const b = { id: await seedFolder(team.id, "B") };
		const parent = await createKey({
			preset: undefined,
			scopes: ["keys:manage", "folders:read", "videos:read"],
			constraints: {
				folderIds: [a.id],
				videoKinds: ["cut"],
				allowedIps: ["10.0.0.0/8"],
				rateLimitPerMinute: 100,
			},
			expiresInDays: 10,
		});
		const headers = { "cf-connecting-ip": "10.1.2.3" };
		const create = (body: Record<string, unknown>) =>
			withKey(parent.secret, "/api/keys", { method: "POST", headers, body: { name: "child", ...body } });
		return { team, a, a1, b, parent, headers, create };
	}

	it("lets a key create a narrower key, inheriting its constraints and expiry", async () => {
		const { a1, parent, create } = await narrowParent();
		const res = await create({
			scopes: ["folders:read"],
			constraints: { folderIds: [a1.id] },
			expiresInDays: 365,
		});
		expect(res.status).toBe(201);
		const { key } = (await res.json()) as ApiKeySecretResponse;
		expect(key.createdByKeyId).toBe(parent.key.id);
		expect(key.constraints).toEqual({
			folderIds: [a1.id],
			videoKinds: ["cut"],
			allowedIps: ["10.0.0.0/8"],
			rateLimitPerMinute: 100,
		});
		// Never outlives its parent (Better Auth takes expiry in whole seconds).
		expect(key.expiresAt).toBeLessThanOrEqual(parent.key.expiresAt ?? 0);
		expect(key.expiresAt).toBeGreaterThan((parent.key.expiresAt ?? 0) - 3000);
	});

	it.each([
		["a scope it doesn't have", { scopes: ["videos:write"] }, "insufficient_scope"],
		[
			"a folder outside its folders",
			{ scopes: ["folders:read"], constraints: { folderIds: ["B"] } },
			"outside_key_constraints",
		],
		[
			"a missing folder",
			{ scopes: ["folders:read"], constraints: { folderIds: ["missing"] } },
			"outside_key_constraints",
		],
		[
			"another video kind",
			{ scopes: ["folders:read"], constraints: { videoKinds: ["raw"] } },
			"outside_key_constraints",
		],
		[
			"a wider IP range",
			{ scopes: ["folders:read"], constraints: { allowedIps: ["0.0.0.0/0"] } },
			"outside_key_constraints",
		],
		[
			"a higher rate limit",
			{ scopes: ["folders:read"], constraints: { rateLimitPerMinute: 101 } },
			"outside_key_constraints",
		],
	])("refuses to create a key with %s", async (_label, body, code) => {
		const { b, create } = await narrowParent();
		const patched = JSON.parse(JSON.stringify(body).replace('"B"', JSON.stringify(b.id)));
		const res = await create(patched);
		expect(res.status).toBe(403);
		expect(await errorCode(res)).toBe(code);
	});

	it("refuses to edit or rotate a broader key, and only narrows on PATCH", async () => {
		const { a1, parent, headers } = await narrowParent();
		// A broader key of the same user, made in the app.
		const broad = await createKey();
		const rotate = await withKey(parent.secret, `/api/keys/${broad.key.id}/rotate`, {
			method: "POST",
			headers,
		});
		expect(rotate.status).toBe(403);
		const rename = await withKey(parent.secret, `/api/keys/${broad.key.id}`, {
			method: "PATCH",
			headers,
			body: { name: "renamed" },
		});
		expect(rename.status).toBe(403);

		// A child it made can be narrowed and rotated, never widened.
		const childRes = await withKey(parent.secret, "/api/keys", {
			method: "POST",
			headers,
			body: { name: "child", scopes: ["folders:read", "videos:read"] },
		});
		const child = (await childRes.json()) as ApiKeySecretResponse;
		const widen = await withKey(parent.secret, `/api/keys/${child.key.id}`, {
			method: "PATCH",
			headers,
			body: { scopes: ["folders:read", "videos:read", "keys:manage"] },
		});
		expect(widen.status).toBe(403);
		expect(await errorCode(widen)).toBe("insufficient_scope");
		const unlimit = await withKey(parent.secret, `/api/keys/${child.key.id}`, {
			method: "PATCH",
			headers,
			body: { constraints: { allowedIps: null } },
		});
		expect(unlimit.status).toBe(403);
		expect(await errorCode(unlimit)).toBe("outside_key_constraints");
		const later = await withKey(parent.secret, `/api/keys/${child.key.id}`, {
			method: "PATCH",
			headers,
			body: { expiresAt: (child.key.expiresAt ?? 0) + 1000 },
		});
		expect(later.status).toBe(403);

		const narrow = await withKey(parent.secret, `/api/keys/${child.key.id}`, {
			method: "PATCH",
			headers,
			body: { name: "narrower", scopes: ["folders:read"], constraints: { folderIds: [a1.id] } },
		});
		expect(narrow.status).toBe(200);
		const narrowed = ((await narrow.json()) as { key: ApiKey }).key;
		expect(narrowed.name).toBe("narrower");
		expect(narrowed.scopes).toEqual(["folders:read"]);
		expect(narrowed.constraints.folderIds).toEqual([a1.id]);

		const rotated = await withKey(parent.secret, `/api/keys/${child.key.id}/rotate`, {
			method: "POST",
			headers,
		});
		expect(rotated.status).toBe(200);
		const { secret: newSecret } = (await rotated.json()) as ApiKeySecretResponse;
		expect(newSecret).not.toBe(child.secret);
		expect((await withKey(child.secret, "/api/whoami", { headers })).status).toBe(401);
		const viaNew = await withKey(newSecret, "/api/folders", { headers });
		expect(viaNew.status).toBe(200);
	});

	it("lets an Access user widen nothing either: PATCH only narrows", async () => {
		await setup();
		const { key } = await createKey({ preset: "read-only" });
		const res = await call(`/api/keys/${key.id}`, { method: "PATCH", body: { scopes: ["videos:write"] } });
		expect(res.status).toBe(403);
		const constraintsWiden = await call(`/api/keys/${key.id}`, {
			method: "PATCH",
			body: { constraints: { rateLimitPerMinute: 600 } },
		});
		expect(constraintsWiden.status).toBe(403);
		const ok = await call(`/api/keys/${key.id}`, {
			method: "PATCH",
			body: { constraints: { rateLimitPerMinute: 10 } },
		});
		expect(ok.status).toBe(200);
	});
});

describe("visibility and revocation", () => {
	it("shows members their own keys and admins every key", async () => {
		await setup();
		const mine = await createKey({ preset: "read-only" }, MEMBER);
		const admins = await createKey();
		const memberList = await json<KeyList>("/api/keys", { as: MEMBER });
		expect(memberList.data.map((k) => k.id)).toEqual([mine.key.id]);
		const adminList = await json<KeyList>("/api/keys");
		expect(adminList.data.map((k) => k.id).sort()).toEqual([mine.key.id, admins.key.id].sort());
		// The list never carries secrets.
		expect(JSON.stringify(adminList)).not.toContain(mine.secret.slice(12));

		// Members can't touch others' keys; admins can revoke but not rotate them.
		expect((await call(`/api/keys/${admins.key.id}`, { as: MEMBER, method: "DELETE" })).status).toBe(404);
		expect((await call(`/api/keys/${mine.key.id}/rotate`, { method: "POST" })).status).toBe(403);
		const revoked = await json<{ key: ApiKey }>(`/api/keys/${mine.key.id}`, { method: "DELETE" });
		expect(revoked.key.revokedAt).not.toBeNull();
		const rows = await getDb(env).select().from(events).where(eq(events.type, "key.revoked"));
		expect(rows).toHaveLength(1);
	});

	it("lets a key revoke itself, after which it stops working", async () => {
		await setup();
		const { key, secret } = await createKey({ preset: "read-only", scopes: ["keys:manage"] });
		const res = await withKey(secret, `/api/keys/${key.id}`, { method: "DELETE" });
		expect(res.status).toBe(200);
		const after = await withKey(secret, "/api/whoami");
		expect(after.status).toBe(401);
		expect(await errorCode(after)).toBe("api_key_revoked");
		// Editing a revoked key is refused.
		expect((await call(`/api/keys/${key.id}`, { method: "PATCH", body: { name: "x" } })).status).toBe(409);
	});
});

describe("Idempotency-Key", () => {
	it("replays the first response for the same request, and refuses a different one", async () => {
		await setup();
		const { secret } = await createKey();
		const send = (name: string, key = "idem-1") =>
			withKey(secret, "/api/folders", {
				method: "POST",
				headers: { "idempotency-key": key },
				body: { name },
			});
		const first = await send("Once");
		expect(first.status).toBe(201);
		const created = ((await first.json()) as { folder: Folder }).folder;
		const replay = await send("Once");
		expect(replay.status).toBe(201);
		expect(replay.headers.get("idempotent-replayed")).toBe("true");
		expect(((await replay.json()) as { folder: Folder }).folder.id).toBe(created.id);
		const list = await json<ListResponse<Folder>>("/api/folders");
		expect(list.data.filter((p) => p.name === "Once")).toHaveLength(1);

		const conflict = await send("Different");
		expect(conflict.status).toBe(409);
		expect(await errorCode(conflict)).toBe("idempotency_conflict");

		// Another key may use the same Idempotency-Key independently.
		expect((await send("Other key", "idem-2")).status).toBe(201);
	});

	it("is per principal, works for Access users, and refuses a request still in flight", async () => {
		await setup();
		const headers = { "idempotency-key": "same" };
		const a = await call("/api/folders", { method: "POST", headers, body: { name: "Admin's" } });
		const b = await call("/api/folders", { as: MEMBER, method: "POST", headers, body: { name: "Member's" } });
		expect(a.status).toBe(201);
		expect(b.status).toBe(201);

		// Simulate the first request still running.
		await getDb(env)
			.update(idempotencyKeys)
			.set({ status: 0 })
			.where(eq(idempotencyKeys.principal, `user:${await userId(MEMBER)}`));
		const busy = await call("/api/folders", {
			as: MEMBER,
			method: "POST",
			headers,
			body: { name: "Member's" },
		});
		expect(busy.status).toBe(409);
	});

	it("purges rows older than 24 hours", async () => {
		const db = getDb(env);
		const now = Date.now();
		await db.insert(idempotencyKeys).values([
			{
				principal: "p",
				key: "old",
				requestHash: "h",
				status: 200,
				responseBody: "{}",
				createdAt: now - 25 * 3600_000,
			},
			{ principal: "p", key: "new", requestHash: "h", status: 200, responseBody: "{}", createdAt: now },
		]);
		expect(await purgeExpiredIdempotencyKeys(db, now)).toBe(1);
		expect((await db.select().from(idempotencyKeys)).map((r) => r.key)).toEqual(["new"]);
	});
});

describe("audit log", () => {
	it("records writes by keys and Access users, without bodies", async () => {
		const { team } = await setup();
		const { key, secret } = await createKey({ name: "agent" });
		const folder = await createFolder("Audited");
		const res = await withKey(secret, `/api/folders/${folder.id}`, {
			method: "PATCH",
			headers: {
				"cf-connecting-ip": "203.0.113.5",
				"user-agent": "agent/1.0",
				"kinema-request-id": "req_audit-1",
			},
			body: { name: "Secret name in body" },
		});
		expect(res.status).toBe(200);
		// A refused write is recorded too.
		const { secret: readOnly } = await createKey({ preset: "read-only" });
		expect((await withKey(readOnly, `/api/folders/${folder.id}`, { method: "DELETE" })).status).toBe(403);
		// Reads are not.
		await withKey(secret, `/api/folders/${folder.id}`);

		const page = await json<AuditList>("/api/audit");
		const ops = page.data.map((e) => `${e.operation} ${e.status}`);
		expect(ops).toEqual([
			"folders.delete 403",
			"keys.create 201",
			"folders.update 200",
			"folders.create 201",
			"keys.create 201",
		]);
		const update = page.data[2];
		expect(update).toMatchObject({
			method: "PATCH",
			path: `/api/folders/${folder.id}`,
			ip: "203.0.113.5",
			userAgent: "agent/1.0",
			requestId: "req_audit-1",
			targetIds: [folder.id],
			actor: { keyId: key.id, keyName: "agent", user: { email: ADMIN } },
		});
		expect(JSON.stringify(page)).not.toContain("Secret name in body");
		const rows = await getDb(env).select().from(auditLog);
		expect(rows.every((r) => r.teamId === team.id)).toBe(true);
		expect(rows.every((r) => typeof r.requestId === "string" && r.requestId.length > 0)).toBe(true);
	});

	it("filters by key, user, operation, target and time, and pages by cursor", async () => {
		await setup();
		const { key, secret } = await createKey({ name: "agent" });
		const a = await createFolder("A");
		const b = await createFolder("B");
		await withKey(secret, `/api/folders/${a.id}`, { method: "PATCH", body: { name: "A2" } });
		await call(`/api/folders/${b.id}`, { as: ADMIN, method: "PATCH", body: { name: "B2" } });
		await getDb(env).update(auditLog).set({ createdAt: 1000 }).where(eq(auditLog.operation, "keys.create"));

		const byKey = await json<AuditList>(`/api/audit?keyId=${key.id}`);
		expect(byKey.data.map((e) => e.operation)).toEqual(["folders.update"]);
		const byUser = await json<AuditList>(`/api/audit?userId=${await userId(ADMIN)}`);
		expect(byUser.data).toHaveLength(5);
		expect((await json<AuditList>(`/api/audit?userId=${await userId(MEMBER)}`)).data).toEqual([]);
		const byOp = await json<AuditList>("/api/audit?operation=folders.create");
		expect(byOp.data).toHaveLength(2);
		const byTarget = await json<AuditList>(`/api/audit?target=${b.id}`);
		expect(byTarget.data.map((e) => e.targetIds)).toEqual([[b.id]]);
		const old = await json<AuditList>("/api/audit?until=2000");
		expect(old.data.map((e) => e.operation)).toEqual(["keys.create"]);
		const recent = await json<AuditList>("/api/audit?since=2000");
		expect(recent.data.map((e) => e.operation)).not.toContain("keys.create");

		const first = await json<AuditList>("/api/audit?limit=2");
		expect(first.data).toHaveLength(2);
		expect(first.nextCursor).not.toBeNull();
		const second = await json<AuditList>(`/api/audit?limit=2&cursor=${first.nextCursor}`);
		expect(second.data[0]?.id).toBeLessThan(first.data[1]?.id ?? 0);
		const last = await json<AuditList>(`/api/audit?limit=2&cursor=${second.nextCursor}`);
		expect(last.data).toHaveLength(1);
		expect(last.nextCursor).toBeNull();
		const bad = await call("/api/audit?cursor=nope");
		expect(bad.status).toBe(400);
		expect(await errorCode(bad)).toBe("invalid_cursor");
	});

	it("is admin-only, and refused to folder-limited keys", async () => {
		const { team } = await setup();
		expect((await call("/api/audit", { as: MEMBER })).status).toBe(403);
		const { secret } = await createKey();
		expect((await withKey(secret, "/api/audit")).status).toBe(200);
		const folder = await seedFolder(team.id, "F");
		const { secret: limited } = await createKey({ constraints: { folderIds: [folder] } });
		const res = await withKey(limited, "/api/audit");
		expect(res.status).toBe(403);
		expect(await errorCode(res)).toBe("outside_key_constraints");
	});
});
