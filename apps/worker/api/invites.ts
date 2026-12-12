// Invite links for built-in sign-in (AUTH_MODE=builtin): admins list, create
// and revoke them; people accept them at /auth/invites/:token/accept
// (apps/worker/signin/routes.ts). A link is single use, works for 7 days, may be
// pinned to one email, and carries the role the person joins with. Only the
// SHA-256 of its token is stored, so the URL is returned once, at creation.
// Kinema sends no email: the admin copies the link and sends it themselves.
// In Access mode people join through Access, so all three refuse (409).
import { and, desc, eq, gt, inArray, isNull } from "drizzle-orm";
import type { Context } from "hono";
import { Hono } from "hono";
import { type CreatedInvite, createInviteBody, INVITE_TTL_MS, type Invite } from "#shared/auth.ts";
import { authMode } from "../auth.ts";
import { currentTeam } from "../bootstrap.ts";
import type { Db } from "../db/client.ts";
import { invites } from "../db/schema/auth.ts";
import { users } from "../db/schema.ts";
import { emitEvent } from "../events/emit.ts";
import { type AppEnv, apiError, newId } from "../http.ts";
import { siteFor } from "../mcp/site.ts";
import { parseBody, requireAdmin } from "./access.ts";
import { cursorOffset, offsetPage, operationQuery, parseQuery } from "./conventions.ts";
import { hashSecret, newSecret } from "./key-secret.ts";

export const invitesRoutes = new Hono<AppEnv>();

type InviteRow = typeof invites.$inferSelect;

function requireBuiltin(c: Context<AppEnv>): void {
	if (authMode(c.env) !== "builtin") {
		apiError(
			409,
			"builtin_auth_off",
			"Invites are for built-in sign-in; this deployment uses Cloudflare Access.",
		);
	}
}

async function toInvites(db: Db, rows: InviteRow[]): Promise<Invite[]> {
	const ids = [...new Set(rows.map((row) => row.createdByUserId))];
	const creators =
		ids.length === 0
			? []
			: await db
					.select({ id: users.id, name: users.name, email: users.email })
					.from(users)
					.where(inArray(users.id, ids));
	const byId = new Map(creators.map((user) => [user.id, user]));
	return rows.map((row) => ({
		id: row.id,
		email: row.email,
		role: row.role,
		createdBy: byId.get(row.createdByUserId) ?? null,
		createdAt: row.createdAt,
		expiresAt: row.expiresAt,
		acceptedAt: row.acceptedAt,
		revokedAt: row.revokedAt,
	}));
}

invitesRoutes.get("/team/invites", async (c) => {
	requireBuiltin(c);
	requireAdmin(c.get("user"));
	const db = c.get("db");
	const query = parseQuery(c, operationQuery("invites.list")) as { limit: number; cursor?: string };
	const offset = cursorOffset(query.cursor);
	const rows = await db
		.select()
		.from(invites)
		.where(and(isNull(invites.acceptedAt), isNull(invites.revokedAt), gt(invites.expiresAt, Date.now())))
		.orderBy(desc(invites.createdAt), desc(invites.id))
		.limit(query.limit + 1)
		.offset(offset);
	return c.json(offsetPage(await toInvites(db, rows), query.limit, offset));
});

invitesRoutes.post("/team/invites", async (c) => {
	requireBuiltin(c);
	const caller = c.get("user");
	requireAdmin(caller);
	const db = c.get("db");
	const { role, email } = await parseBody(c, createInviteBody);
	const token = newSecret();
	const now = Date.now();
	const [row] = await db
		.insert(invites)
		.values({
			id: newId(),
			tokenHash: await hashSecret(token),
			email: email ?? null,
			role,
			createdByUserId: caller.id,
			createdAt: now,
			expiresAt: now + INVITE_TTL_MS,
		})
		.returning();
	if (!row) throw new Error("invite insert returned no row");
	const [invite] = await toInvites(db, [row]);
	if (!invite) throw new Error("invite mapping returned nothing");
	const team = await currentTeam(db);
	emitEvent(c, { type: "member.invite.created", teamId: team.id, data: { invite } });
	const url = `${siteFor(c.env, c.req.raw).appOrigin}/invite/${token}`;
	return c.json<CreatedInvite>({ invite, url }, 201);
});

invitesRoutes.delete("/team/invites/:inviteId", async (c) => {
	requireBuiltin(c);
	requireAdmin(c.get("user"));
	const db = c.get("db");
	const inviteId = c.req.param("inviteId");
	const current = await db.select().from(invites).where(eq(invites.id, inviteId)).get();
	if (!current) apiError(404, "not_found", "Invite not found.");
	if (current.acceptedAt !== null) apiError(409, "conflict", "This invite was already used.");
	if (current.revokedAt !== null) {
		// Already revoked: nothing changes, no event.
		const [invite] = await toInvites(db, [current]);
		return c.json({ invite });
	}
	const [row] = await db
		.update(invites)
		.set({ revokedAt: Date.now() })
		.where(and(eq(invites.id, inviteId), isNull(invites.revokedAt), isNull(invites.acceptedAt)))
		.returning();
	if (!row) apiError(409, "conflict", "This invite was used or revoked a moment ago.");
	const [invite] = await toInvites(db, [row]);
	if (!invite) throw new Error("invite mapping returned nothing");
	const team = await currentTeam(db);
	emitEvent(c, { type: "member.invite.revoked", teamId: team.id, data: { invite } });
	return c.json({ invite });
});
