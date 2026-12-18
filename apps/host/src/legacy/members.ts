import { Hono } from "hono";
import { updateMemberBody } from "#shared/contract.ts";
import type { AppEnv } from "../../../worker/http.ts";
import { parseBody, requireAdmin } from "../../../worker/api/access.ts";
import { HostError } from "../db/repository.ts";
import { legacyConnection } from "./trash.ts";
import { emitEvent } from "../../../worker/events/emit.ts";
import { currentTeam } from "../../../worker/bootstrap.ts";
export const legacyMemberRoutes = new Hono<AppEnv>();
legacyMemberRoutes.patch("/team/members/:id", async (c) => {
	requireAdmin(c.var.user);
	const { role } = await parseBody(c, updateMemberBody);
	const db = legacyConnection(c.env),
		id = c.req.param("id");
	const user = (await db.query("SELECT * FROM users WHERE id=$1 AND removed_at IS NULL FOR UPDATE", [id]))
		.rows[0];
	if (!user) throw new HostError("not_found", "Member not found", 404);
	if (
		role !== "admin" &&
		(await db.query("SELECT user_id FROM host_owner WHERE user_id=$1", [id])).rows.length
	)
		throw new HostError("last_admin", "The host owner must remain an admin", 409);
	if (
		user.role === "admin" &&
		role !== "admin" &&
		!(await db.query("SELECT id FROM users WHERE role='admin' AND removed_at IS NULL AND id<>$1", [id])).rows
			.length
	)
		throw new HostError("last_admin", "Kinema needs at least one admin", 409);
	await db.query("UPDATE users SET role=$2 WHERE id=$1", [id, role]);
	const member = {
		id,
		email: user.email,
		name: user.name,
		avatarUrl: user.avatar_url,
		role,
		createdAt: Number(user.created_at),
	};
	const team = await currentTeam(c.var.db);
	emitEvent(c, { type: "member.updated", teamId: team.id, data: { member, previous: { role: user.role } } });
	return c.json({ member });
});
legacyMemberRoutes.delete("/team/members/:id", async (c) => {
	requireAdmin(c.var.user);
	const db = legacyConnection(c.env),
		id = c.req.param("id");
	const user = (await db.query("SELECT * FROM users WHERE id=$1 AND removed_at IS NULL FOR UPDATE", [id]))
		.rows[0];
	if (!user) throw new HostError("not_found", "Member not found", 404);
	if (
		id === c.var.user.id ||
		(await db.query("SELECT user_id FROM host_owner WHERE user_id=$1", [id])).rows.length
	)
		throw new HostError("conflict", "The host owner cannot be removed", 409);
	if (
		user.role === "admin" &&
		!(await db.query("SELECT id FROM users WHERE role='admin' AND removed_at IS NULL AND id<>$1", [id])).rows
			.length
	)
		throw new HostError("last_admin", "Kinema needs at least one admin", 409);
	const keys = (
		await db.query("SELECT id FROM apikeys WHERE reference_id=$1 AND enabled=true", [id])
	).rows.map((r) => r.id);
	const hooks = (
		await db.query("SELECT id FROM webhooks WHERE owner_user_id=$1 AND enabled=true", [id])
	).rows.map((r) => r.id);
	const dryRun = ["true", "1"].includes(c.req.query("dryRun") ?? "");
	if (!dryRun) {
		await db.query("UPDATE users SET removed_at=$2 WHERE id=$1", [id, Date.now()]);
		await db.query("DELETE FROM sessions WHERE user_id=$1", [id]);
		await db.query(
			"UPDATE host_device_sessions SET revoked_at=clock_timestamp() WHERE user_id=$1 AND revoked_at IS NULL",
			[id],
		);
		await db.query("UPDATE apikeys SET enabled=false WHERE reference_id=$1", [id]);
		await db.query(
			"UPDATE webhooks SET enabled=false,disabled_reason='Owner removed from the team.' WHERE owner_user_id=$1",
			[id],
		);
	}
	const member = {
		id,
		email: user.email,
		name: user.name,
		avatarUrl: user.avatar_url,
		role: user.role,
		createdAt: Number(user.created_at),
	};
	if (!dryRun) {
		const team = await currentTeam(c.var.db);
		emitEvent(c, { type: "member.removed", teamId: team.id, data: { member } });
	}
	return c.json({ member, dryRun, removed: !dryRun, revokedKeyIds: keys, disabledWebhookIds: hooks });
});
