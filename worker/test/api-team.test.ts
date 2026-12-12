// The team and its members: GET/PATCH /team, GET /team/members,
// PATCH/DELETE /team/members/:userId.
import { env } from "cloudflare:test";
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { ListResponse, MemberRemoval, Team, User } from "#shared/contract.ts";
import { loadKey } from "../api/key-store.ts";
import { upsertUser } from "../auth.ts";
import { defaultTeam, ensureDefaultTeam } from "../bootstrap.ts";
import { getDb } from "../db/client.ts";
import { apiKeys } from "../db/schema/auth.ts";
import { comments, events, teams, users, videoFiles, webhooks } from "../db/schema.ts";
import {
	ADMIN,
	call,
	json,
	MEMBER,
	resetTables,
	seedApiKey,
	seedFolder,
	seedVideo,
	setRole,
	setup,
	userId,
	VIEWER,
} from "./api-helpers.ts";

beforeEach(resetTables);

const db = () => getDb(env);

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

async function errorCode(res: Response): Promise<string> {
	return ((await res.json()) as { error: { code: string } }).error.code;
}

async function eventTypes(): Promise<string[]> {
	return (await db().select().from(events).orderBy(events.id)).map((e) => e.type);
}

async function seedComment(
	videoId: string,
	authorId: string,
	options: { resolved?: boolean; parentId?: string } = {},
) {
	const id = crypto.randomUUID();
	const now = Date.now();
	await db()
		.insert(comments)
		.values({
			id,
			videoId,
			authorId,
			text: "note",
			timestampSeconds: 1,
			resolved: options.resolved ?? false,
			parentId: options.parentId ?? null,
			createdAt: now,
			updatedAt: now,
		});
	return id;
}

async function readyFiles(videoId: string, sourceBytes: number, proxyBytes: number) {
	for (const [role, sizeBytes] of [
		["source", sourceBytes],
		["proxy", proxyBytes],
	] as const) {
		await db()
			.update(videoFiles)
			.set({ status: "ready", sizeBytes, key: `${videoId}/${role}` })
			.where(and(eq(videoFiles.videoId, videoId), eq(videoFiles.role, role)));
	}
}

describe("the default team", () => {
	it("is named by DEFAULT_TEAM_NAME / DEFAULT_TEAM_SLUG, else Kinema / kinema", () => {
		expect(defaultTeam({ DEFAULT_TEAM_NAME: "Acme Films", DEFAULT_TEAM_SLUG: "acme" })).toEqual({
			name: "Acme Films",
			slug: "acme",
		});
		expect(defaultTeam({ DEFAULT_TEAM_NAME: " ", DEFAULT_TEAM_SLUG: "" })).toEqual({
			name: "Kinema",
			slug: "kinema",
		});
	});

	it("is created only in an empty database: an existing team is kept, whatever its slug", async () => {
		const db = getDb(env);
		await db.insert(teams).values({ id: "t_existing", name: "Acme", slug: "acme", createdAt: 1 });
		await ensureDefaultTeam(db, { name: "Kinema", slug: "kinema" });
		expect(await db.select({ slug: teams.slug }).from(teams)).toEqual([{ slug: "acme" }]);
		const body = await json<{ team: Team }>("/api/team");
		expect(body.team).toMatchObject({ id: "t_existing", name: "Acme", slug: "acme" });
	});
});

describe("GET /team", () => {
	it("returns the team with counts and storage, and an ETag", async () => {
		const { team, admin } = await setup();
		const shoots = await seedFolder(team.id, "Shoots");
		const day1 = await seedFolder(team.id, "Day 1", shoots);
		await seedFolder(team.id, "Archive");
		const v1 = await seedVideo(shoots, { title: "Cut v1" });
		const v2 = await seedVideo(shoots, { title: "Cut v2", stackId: v1, versionNumber: 2 });
		const raw = await seedVideo(day1, { kind: "raw", title: "A001" });
		const open = await seedComment(v2, admin.id);
		await seedComment(v2, admin.id, { parentId: open });
		await seedComment(v1, admin.id, { resolved: true });
		await readyFiles(v2, 1000, 100);
		await readyFiles(raw, 500, 50);

		const res = await call("/api/team", { as: VIEWER });
		expect(res.status).toBe(200);
		const body = (await res.json()) as { team: Team };
		expect(res.headers.get("etag")).toBe(`"${body.team.etag}"`);
		expect(body.team).toMatchObject({
			id: team.id,
			name: "Kinema",
			slug: "kinema",
			counts: { members: 3, folders: 3, videos: 3, cuts: 1, rawClips: 1, comments: 3, openComments: 1 },
			storage: { bytes: 1650, sourceBytes: 1500, proxyBytes: 150 },
		});
		expect(body.team.updatedAt).toBe(body.team.createdAt);
		// Validates against the registry's response schema.
		await json("/api/team");
	});

	it("counts only what a folder- or kind-limited key can see", async () => {
		const { team } = await setup();
		const mine = await seedFolder(team.id, "Mine");
		const inside = await seedFolder(team.id, "Inside", mine);
		const other = await seedFolder(team.id, "Other");
		const cut = await seedVideo(inside, { title: "Cut" });
		const raw = await seedVideo(mine, { kind: "raw", title: "Raw" });
		await seedVideo(other, { title: "Hidden" });
		await readyFiles(cut, 10, 1);
		await readyFiles(raw, 20, 2);

		const folderKey = await seedApiKey(MEMBER, { scopes: ["team:read"], folderIds: [mine] });
		const limited = await json<{ team: Team }>("/api/team", { headers: bearer(folderKey.token) });
		expect(limited.team.counts).toMatchObject({ members: 3, folders: 2, videos: 2, cuts: 1, rawClips: 1 });
		expect(limited.team.storage.bytes).toBe(33);

		const kindKey = await seedApiKey(MEMBER, { scopes: ["team:read"], videoKinds: ["raw"] });
		const raws = await json<{ team: Team }>("/api/team", { headers: bearer(kindKey.token) });
		expect(raws.team.counts).toMatchObject({ folders: 3, videos: 1, cuts: 0, rawClips: 1 });
		expect(raws.team.storage.bytes).toBe(22);
	});

	it("needs team:read for API keys", async () => {
		await setup();
		const key = await seedApiKey(MEMBER, { scopes: ["folders:read"] });
		const res = await call("/api/team", { headers: bearer(key.token) });
		expect(res.status).toBe(403);
		expect(await errorCode(res)).toBe("insufficient_scope");
	});
});

describe("PATCH /team", () => {
	it("renames the team for admins, with If-Match, and emits team.updated", async () => {
		await setup();
		const before = await json<{ team: Team }>("/api/team");

		const stale = await call("/api/team", {
			method: "PATCH",
			body: { name: "Acme Films" },
			headers: { "if-match": `"${before.team.etag}-old"` },
		});
		expect(stale.status).toBe(412);
		expect(await errorCode(stale)).toBe("precondition_failed");

		const renamed = await json<{ team: Team }>("/api/team", {
			method: "PATCH",
			body: { name: "  Acme Films " },
			headers: { "if-match": `"${before.team.etag}"` },
		});
		expect(renamed.team.name).toBe("Acme Films");
		expect(renamed.team.etag).not.toBe(before.team.etag);
		expect(renamed.team.updatedAt).toBeGreaterThan(before.team.updatedAt);

		// The old etag is stale now.
		const again = await call("/api/team", {
			method: "PATCH",
			body: { name: "Again" },
			headers: { "if-match": before.team.etag },
		});
		expect(again.status).toBe(412);

		expect((await json<{ team: Team }>("/api/team")).team.name).toBe("Acme Films");
		const [event] = await db().select().from(events).where(eq(events.type, "team.updated"));
		expect(event?.data).toMatchObject({ team: { name: "Acme Films" }, previous: { name: "Kinema" } });
		expect(event?.projectId).toBeNull();
	});

	it("refuses members, viewers, bad bodies and constrained keys", async () => {
		const { team } = await setup();
		for (const as of [MEMBER, VIEWER]) {
			const res = await call("/api/team", { as, method: "PATCH", body: { name: "x" } });
			expect(res.status).toBe(403);
			expect(await errorCode(res)).toBe("forbidden");
		}
		expect((await call("/api/team", { method: "PATCH", body: { name: "" } })).status).toBe(400);

		const folder = await seedFolder(team.id, "F");
		const limited = await seedApiKey(ADMIN, { scopes: ["team:write"], folderIds: [folder] });
		const res = await call("/api/team", {
			method: "PATCH",
			body: { name: "x" },
			headers: bearer(limited.token),
		});
		expect(res.status).toBe(403);
		expect(await errorCode(res)).toBe("outside_key_constraints");

		// A member's key never has team:write, whatever it stores.
		const memberKey = await seedApiKey(MEMBER, { scopes: ["team:write"] });
		const denied = await call("/api/team", {
			method: "PATCH",
			body: { name: "x" },
			headers: bearer(memberKey.token),
		});
		expect(await errorCode(denied)).toBe("insufficient_scope");

		const adminKey = await seedApiKey(ADMIN, { scopes: ["team:write"] });
		const ok = await json<{ team: Team }>("/api/team", {
			method: "PATCH",
			body: { name: "By key" },
			headers: bearer(adminKey.token),
		});
		expect(ok.team.name).toBe("By key");
	});
});

describe("GET /team/members", () => {
	it("lists members by name, filters by role and q, pages, and leaves out removed members", async () => {
		await setup();
		await upsertUser(db(), env, "zed@example.com");
		await upsertUser(db(), env, "gone@example.com");
		await db().update(users).set({ removedAt: Date.now() }).where(eq(users.email, "gone@example.com"));

		const all = await json<ListResponse<User>>("/api/team/members", { as: VIEWER });
		expect(all.data.map((m) => m.email)).toEqual([MEMBER, ADMIN, VIEWER, "zed@example.com"]);
		expect(all.nextCursor).toBeNull();

		const admins = await json<ListResponse<User>>("/api/team/members?role=admin");
		expect(admins.data.map((m) => m.email)).toEqual([ADMIN]);
		const some = await json<ListResponse<User>>("/api/team/members?role=viewer,member");
		expect(some.data.map((m) => m.email)).toEqual([MEMBER, VIEWER, "zed@example.com"]);
		const byQ = await json<ListResponse<User>>("/api/team/members?q=VIEW");
		expect(byQ.data.map((m) => m.email)).toEqual([VIEWER]);
		// LIKE wildcards are literal.
		expect((await json<ListResponse<User>>("/api/team/members?q=%25")).data).toEqual([]);

		const first = await json<ListResponse<User>>("/api/team/members?limit=3");
		expect(first.data).toHaveLength(3);
		expect(first.nextCursor).toEqual(expect.any(String));
		const second = await json<ListResponse<User>>(`/api/team/members?limit=3&cursor=${first.nextCursor}`);
		expect(second.data.map((m) => m.email)).toEqual(["zed@example.com"]);
		expect(second.nextCursor).toBeNull();

		const bad = await call("/api/team/members?role=owner");
		expect(bad.status).toBe(400);
		expect(await errorCode(bad)).toBe("invalid_query");
		expect(await errorCode(await call("/api/team/members?cursor=nope"))).toBe("invalid_cursor");
		expect((await call("/api/team/members?limit=500")).status).toBe(400);
	});
});

describe("PATCH /team/members/:userId", () => {
	it("lets only admins change roles, keeps one admin, and emits member.updated", async () => {
		const { admin, member } = await setup();

		const forbidden = await call(`/api/team/members/${member.id}`, {
			as: MEMBER,
			method: "PATCH",
			body: { role: "admin" },
		});
		expect(forbidden.status).toBe(403);

		const promoted = await json<{ member: User }>(`/api/team/members/${member.id}`, {
			method: "PATCH",
			body: { role: "admin" },
		});
		expect(promoted.member).toMatchObject({ id: member.id, role: "admin" });

		// Unchanged role: no event.
		await json(`/api/team/members/${member.id}`, { method: "PATCH", body: { role: "admin" } });

		// Two admins: demoting the original is fine; demoting the last one isn't.
		await json(`/api/team/members/${admin.id}`, { as: MEMBER, method: "PATCH", body: { role: "member" } });
		const last = await call(`/api/team/members/${member.id}`, {
			as: MEMBER,
			method: "PATCH",
			body: { role: "viewer" },
		});
		expect(last.status).toBe(409);
		expect(await errorCode(last)).toBe("last_admin");

		const bad = await call(`/api/team/members/${member.id}`, {
			as: MEMBER,
			method: "PATCH",
			body: { role: "owner" },
		});
		expect(bad.status).toBe(400);
		expect(
			(await call("/api/team/members/missing", { as: MEMBER, method: "PATCH", body: { role: "viewer" } }))
				.status,
		).toBe(404);

		const updates = await db().select().from(events).where(eq(events.type, "member.updated"));
		expect(updates).toHaveLength(2);
		expect(updates[0]?.data).toMatchObject({
			member: { id: member.id, role: "admin" },
			previous: { role: "member" },
		});
	});

	it("won't demote someone listed in ADMIN_EMAILS, and doesn't count removed admins", async () => {
		await setup();
		const listed = await upsertUser(db(), env, "admin@example.com"); // ADMIN_EMAILS in the test env
		const res = await call(`/api/team/members/${listed.id}`, { method: "PATCH", body: { role: "member" } });
		expect(res.status).toBe(409);
		expect(await errorCode(res)).toBe("admin_email");

		// The listed admin is removed: the tester is now the only admin left.
		await db().update(users).set({ removedAt: Date.now() }).where(eq(users.id, listed.id));
		const self = await call(`/api/team/members/${await userId(ADMIN)}`, {
			method: "PATCH",
			body: { role: "member" },
		});
		expect(await errorCode(self)).toBe("last_admin");
		// A removed member can't be edited.
		expect(
			(await call(`/api/team/members/${listed.id}`, { method: "PATCH", body: { role: "admin" } })).status,
		).toBe(404);
	});

	it("is refused for constrained keys and needs members:write", async () => {
		const { team, member } = await setup();
		const folder = await seedFolder(team.id, "F");
		const limited = await seedApiKey(ADMIN, { scopes: ["members:write"], folderIds: [folder] });
		const res = await call(`/api/team/members/${member.id}`, {
			method: "PATCH",
			body: { role: "viewer" },
			headers: bearer(limited.token),
		});
		expect(await errorCode(res)).toBe("outside_key_constraints");
		const readOnly = await seedApiKey(ADMIN, { scopes: ["team:read"] });
		const denied = await call(`/api/team/members/${member.id}`, {
			method: "PATCH",
			body: { role: "viewer" },
			headers: bearer(readOnly.token),
		});
		expect(await errorCode(denied)).toBe("insufficient_scope");
	});
});

describe("DELETE /team/members/:userId", () => {
	async function seedWebhook(ownerUserId: string, enabled = true) {
		const id = crypto.randomUUID();
		await db().insert(webhooks).values({
			id,
			url: "https://example.com/hook",
			secret: "s",
			ownerUserId,
			enabled,
			createdAt: Date.now(),
		});
		return id;
	}

	it("dry-runs, then removes: revokes keys, disables webhooks, blocks sign-in", async () => {
		const { member } = await setup();
		const key = await seedApiKey(MEMBER, { scopes: ["team:read"] });
		const revokedAlready = await seedApiKey(MEMBER, { scopes: ["team:read"] });
		await db().update(apiKeys).set({ enabled: false }).where(eq(apiKeys.id, revokedAlready.id));
		const hook = await seedWebhook(member.id);
		await seedWebhook(member.id, false);
		expect((await call("/api/whoami", { headers: bearer(key.token) })).status).toBe(200);

		const dry = await json<MemberRemoval>(`/api/team/members/${member.id}?dryRun=true`, { method: "DELETE" });
		expect(dry).toEqual({
			member: expect.objectContaining({ id: member.id, email: MEMBER }),
			dryRun: true,
			removed: false,
			revokedKeyIds: [key.id],
			disabledWebhookIds: [hook],
		});
		expect((await call("/api/whoami", { as: MEMBER })).status).toBe(200);
		expect(await eventTypes()).toEqual([]);

		const removed = await json<MemberRemoval>(`/api/team/members/${member.id}`, { method: "DELETE" });
		expect(removed).toMatchObject({
			dryRun: false,
			removed: true,
			revokedKeyIds: [key.id],
			disabledWebhookIds: [hook],
		});

		const keyRow = await loadKey(db(), key.id);
		expect(keyRow?.revokedAt).toEqual(expect.any(Number));
		const hookRow = await db().select().from(webhooks).where(eq(webhooks.id, hook)).get();
		expect(hookRow).toMatchObject({ enabled: false, disabledReason: "Owner removed from the team." });

		// Signing in is refused; so is the (revoked) key.
		const signIn = await call("/api/whoami", { as: MEMBER });
		expect(signIn.status).toBe(403);
		expect(await errorCode(signIn)).toBe("user_removed");
		expect((await call("/api/whoami", { headers: bearer(key.token) })).status).toBe(401);

		const list = await json<ListResponse<User>>("/api/team/members");
		expect(list.data.map((m) => m.email)).not.toContain(MEMBER);
		expect((await call(`/api/team/members/${member.id}`, { method: "DELETE" })).status).toBe(404);

		const [event] = await db().select().from(events).where(eq(events.type, "member.removed"));
		expect(event?.data).toMatchObject({ member: { id: member.id }, revokedKeyIds: [key.id] });
	});

	it("refuses removing yourself, ADMIN_EMAILS admins, and non-admins", async () => {
		const { admin, viewer } = await setup();
		const self = await call(`/api/team/members/${admin.id}`, { method: "DELETE" });
		expect(self.status).toBe(409);
		expect(await errorCode(self)).toBe("conflict");

		const listed = await upsertUser(db(), env, "admin@example.com");
		const listedRes = await call(`/api/team/members/${listed.id}?dryRun=true`, { method: "DELETE" });
		expect(await errorCode(listedRes)).toBe("admin_email");

		const byMember = await call(`/api/team/members/${viewer.id}`, { as: MEMBER, method: "DELETE" });
		expect(byMember.status).toBe(403);
		expect((await call("/api/team/members/missing", { method: "DELETE" })).status).toBe(404);
		expect((await call(`/api/team/members/${viewer.id}?dryRun=maybe`, { method: "DELETE" })).status).toBe(
			400,
		);
	});

	it("removes another admin while one remains", async () => {
		await setup();
		await setRole(MEMBER, "admin");
		const memberId = await userId(MEMBER);
		const res = await json<MemberRemoval>(`/api/team/members/${memberId}`, { method: "DELETE" });
		expect(res.member.role).toBe("admin");
		expect(res.removed).toBe(true);
	});
});
