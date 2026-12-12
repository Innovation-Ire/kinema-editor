// The team (implicit: every caller has exactly one) and its members.
//
// GET /team counts what the caller can see: a key limited to some folders or
// video kinds gets counts and storage for those only. Member management is
// admin-only and refused for constrained keys (the registry says so; Access
// users are checked here).
import { and, asc, eq, inArray, isNull, or, type SQL, sql } from "drizzle-orm";
import { Hono } from "hono";
import {
	ROLES,
	type Role,
	type Team,
	type User,
	updateMemberBody,
	updateTeamBody,
} from "#shared/contract.ts";
import { splitList } from "#shared/query.ts";
import { isAdminEmail } from "../auth.ts";
import { currentTeam } from "../bootstrap.ts";
import type { Db, TeamRow, UserRow } from "../db/client.ts";
import { apiKeys, sessions } from "../db/schema/auth.ts";
import { comments, projects, teams, users, videoFiles, videos, webhooks } from "../db/schema.ts";
import { emitEvent } from "../events/emit.ts";
import { type AppEnv, apiError, type Principal } from "../http.ts";
import { signalTeam } from "../rooms/signal.ts";
import { createAuth } from "../signin/better-auth.ts";
import { afterResponse, parseBody, requireAdmin } from "./access.ts";
import {
	checkIfMatch,
	cursorOffset,
	etagOf,
	isDryRun,
	offsetPage,
	operationQuery,
	parseQuery,
	setEtag,
} from "./conventions.ts";
import { likePattern } from "./folder-scope.ts";
import { folderVisibilityCondition, type Viewer, videoVisibilityConditions } from "./key-scope.ts";
import { toKeyRow, updateKey } from "./key-store.ts";
import { type QueryRows, toUser } from "./mappers.ts";
import { hotRoute } from "./prefetch.ts";

export const teamRoutes = new Hono<AppEnv>();

const WEBHOOK_DISABLED_REASON = "Owner removed from the team.";

/** A team row's etag: updatedAt, or createdAt before the first rename. */
function teamUpdatedAt(row: TeamRow): number {
	return row.updatedAt ?? row.createdAt;
}

/**
 * The counts and storage of what the viewer can see in a team, for one batch
 * (shape with teamFrom). `gate` (a prefetch's, apps/worker/api/prefetch.ts) is
 * ANDed into the member count, the one read not keyed by the team.
 */
function teamCountQueries(db: Db, viewer: Viewer, teamId: string | SQL, gate?: SQL) {
	const visibleVideos = and(eq(projects.teamId, teamId), ...videoVisibilityConditions(viewer));
	return [
		db
			.select({ n: sql<number>`count(*)` })
			.from(users)
			.where(and(isNull(users.removedAt), gate)),
		db
			.select({ n: sql<number>`count(*)` })
			.from(projects)
			.where(and(eq(projects.teamId, teamId), folderVisibilityCondition(viewer) ?? undefined)),
		db
			.select({
				videos: sql<number>`count(*)`,
				cuts: sql<number>`coalesce(sum(case when ${videos.supersededById} is null and ${videos.kind} = 'cut' then 1 else 0 end), 0)`,
				rawClips: sql<number>`coalesce(sum(case when ${videos.supersededById} is null and ${videos.kind} = 'raw' then 1 else 0 end), 0)`,
			})
			.from(videos)
			.innerJoin(projects, eq(projects.id, videos.projectId))
			.where(visibleVideos),
		db
			.select({
				comments: sql<number>`count(*)`,
				open: sql<number>`coalesce(sum(case when ${comments.resolved} or ${comments.parentId} is not null then 0 else 1 end), 0)`,
			})
			.from(comments)
			.innerJoin(videos, eq(videos.id, comments.videoId))
			.innerJoin(projects, eq(projects.id, videos.projectId))
			.where(visibleVideos),
		db
			.select({
				source: sql<number>`coalesce(sum(case when ${videoFiles.role} = 'source' then ${videoFiles.sizeBytes} else 0 end), 0)`,
				proxy: sql<number>`coalesce(sum(case when ${videoFiles.role} = 'proxy' then ${videoFiles.sizeBytes} else 0 end), 0)`,
			})
			.from(videoFiles)
			.innerJoin(videos, eq(videos.id, videoFiles.videoId))
			.innerJoin(projects, eq(projects.id, videos.projectId))
			.where(and(eq(videoFiles.status, "ready"), visibleVideos)),
	] as const;
}

/** The team with teamCountQueries' rows. */
function teamFrom(
	row: TeamRow,
	[[members], [folders], [videoCounts], [commentCounts], [storage]]: QueryRows<
		ReturnType<typeof teamCountQueries>
	>,
): Team {
	const sourceBytes = Number(storage?.source ?? 0);
	const proxyBytes = Number(storage?.proxy ?? 0);
	const updatedAt = teamUpdatedAt(row);
	return {
		id: row.id,
		name: row.name,
		slug: row.slug,
		createdAt: row.createdAt,
		updatedAt,
		etag: etagOf(updatedAt),
		counts: {
			members: Number(members?.n ?? 0),
			folders: Number(folders?.n ?? 0),
			videos: Number(videoCounts?.videos ?? 0),
			cuts: Number(videoCounts?.cuts ?? 0),
			rawClips: Number(videoCounts?.rawClips ?? 0),
			comments: Number(commentCounts?.comments ?? 0),
			openComments: Number(commentCounts?.open ?? 0),
		},
		storage: { bytes: sourceBytes + proxyBytes, sourceBytes, proxyBytes },
	};
}

/** The team with counts and storage of what the principal can see. */
async function toTeam(db: Db, principal: Principal, row: TeamRow): Promise<Team> {
	// One batch: one D1 request, not five side by side.
	return teamFrom(row, await db.batch(teamCountQueries(db, principal, row.id)));
}

// A hot route (apps/worker/api/prefetch.ts): its counts can ride in the auth batch.
teamRoutes.get(
	"/team",
	hotRoute("team.get", {
		async plan(c, wave, { db, viewer, teamId, gate }) {
			const counts = wave.addAll(teamCountQueries(db, viewer, await teamId(), gate));
			return async () => {
				// The same team the counts were read for (primed by authentication).
				const team = teamFrom(await currentTeam(db), counts());
				setEtag(c, team.etag);
				return c.json({ team });
			};
		},
	}),
);

teamRoutes.patch("/team", async (c) => {
	const db = c.get("db");
	requireAdmin(c.get("user"));
	const { name } = await parseBody(c, updateTeamBody);
	const current = await currentTeam(db);
	const previousUpdatedAt = teamUpdatedAt(current);
	checkIfMatch(c, etagOf(previousUpdatedAt));
	// Always moves the etag forward, even within the same millisecond.
	const updatedAt = Math.max(Date.now(), previousUpdatedAt + 1);
	// With If-Match, the write is a compare-and-set: a rename that lands
	// between the check above and here makes this match nothing.
	const unchanged = c.req.header("if-match")
		? sql`coalesce(${teams.updatedAt}, ${teams.createdAt}) = ${previousUpdatedAt}`
		: undefined;
	const [row] = await db
		.update(teams)
		.set({ name, updatedAt })
		.where(and(eq(teams.id, current.id), unchanged))
		.returning();
	if (!row) {
		apiError(412, "precondition_failed", "The resource changed since you read it.");
	}
	const team = await toTeam(db, c.get("principal"), row);
	afterResponse(c, signalTeam(c.env, row.id, { type: "team.changed", teamId: row.id }));
	emitEvent(c, { type: "team.updated", teamId: row.id, data: { team, previous: { name: current.name } } });
	setEtag(c, team.etag);
	return c.json({ team });
});

// ---------------------------------------------------------------------------
// Members

teamRoutes.get("/team/members", async (c) => {
	const db = c.get("db");
	const query = parseQuery(c, operationQuery("members.list")) as {
		role?: string;
		q?: string;
		limit: number;
		cursor?: string;
	};
	const roles = splitList(query.role);
	const unknown = roles.find((r) => !(ROLES as readonly string[]).includes(r));
	if (unknown) apiError(400, "invalid_query", `role: "${unknown}" isn't one of ${ROLES.join(", ")}.`);
	const conditions: (SQL | undefined)[] = [isNull(users.removedAt)];
	if (roles.length > 0) conditions.push(inArray(users.role, roles as Role[]));
	if (query.q) {
		const pattern = likePattern(query.q);
		conditions.push(
			or(sql`${users.name} like ${pattern} escape '\\'`, sql`${users.email} like ${pattern} escape '\\'`),
		);
	}
	const limit = query.limit;
	const offset = cursorOffset(query.cursor);
	const rows = await db
		.select()
		.from(users)
		.where(and(...conditions))
		.orderBy(asc(users.name), asc(users.email), asc(users.id))
		.limit(limit + 1)
		.offset(offset);
	return c.json(offsetPage(rows.map(toUser), limit, offset));
});

/** A current (not removed) member, or 404. */
async function memberOr404(db: Db, userId: string): Promise<UserRow> {
	const row = await db.select().from(users).where(eq(users.id, userId)).get();
	if (!row || row.removedAt !== null) apiError(404, "not_found", "Member not found.");
	return row;
}

/** SQL: another current admin exists besides `userId`. */
function anotherAdmin(userId: string): SQL {
	return sql`exists (select 1 from users other where other.role = 'admin' and other.removed_at is null and other.id != ${userId})`;
}

teamRoutes.patch("/team/members/:userId", async (c) => {
	const db = c.get("db");
	requireAdmin(c.get("user"));
	const { role } = await parseBody(c, updateMemberBody);
	const target = await memberOr404(db, c.req.param("userId"));
	const team = await currentTeam(db);

	let updated: UserRow | undefined;
	if (target.role === "admin" && role !== "admin") {
		if (isAdminEmail(c.env, target.email)) {
			apiError(409, "admin_email", "This person is an admin through ADMIN_EMAILS.");
		}
		// Conditional update: only demote while another admin remains, so two
		// concurrent demotions can't remove the last admin.
		[updated] = await db
			.update(users)
			.set({ role })
			.where(and(eq(users.id, target.id), isNull(users.removedAt), anotherAdmin(target.id)))
			.returning();
		if (!updated) apiError(409, "last_admin", "Kinema needs at least one admin.");
	} else {
		[updated] = await db
			.update(users)
			.set({ role })
			.where(and(eq(users.id, target.id), isNull(users.removedAt), sql`${users.role} != ${role}`))
			.returning();
	}

	const member: User = toUser(updated ?? target);
	if (updated) {
		afterResponse(c, signalTeam(c.env, team.id, { type: "team.changed", teamId: team.id }));
		emitEvent(c, {
			type: "member.updated",
			teamId: team.id,
			data: { member, previous: { role: target.role } },
		});
	}
	return c.json({ member });
});

/** A member's API keys that aren't revoked, oldest first. */
async function activeKeys(db: Db, userId: string) {
	const rows = await db
		.select()
		.from(apiKeys)
		.where(and(eq(apiKeys.referenceId, userId), eq(apiKeys.enabled, true)))
		.orderBy(asc(apiKeys.createdAt));
	return rows.map(toKeyRow);
}

teamRoutes.delete("/team/members/:userId", async (c) => {
	const db = c.get("db");
	const caller = c.get("user");
	requireAdmin(caller);
	const dryRun = isDryRun(c);
	const target = await memberOr404(db, c.req.param("userId"));
	if (target.id === caller.id) apiError(409, "conflict", "You can't remove yourself from the team.");
	if (isAdminEmail(c.env, target.email)) {
		apiError(409, "admin_email", "This person is an admin through ADMIN_EMAILS.");
	}
	const lastAdmin: () => never = () => apiError(409, "last_admin", "Kinema needs at least one admin.");
	const team = await currentTeam(db);

	if (dryRun) {
		if (target.role === "admin") {
			const other = await db.get<{ ok: number }>(sql`select ${anotherAdmin(target.id)} as ok`);
			if (!other?.ok) lastAdmin();
		}
		const [keys, hooks] = await Promise.all([
			activeKeys(db, target.id),
			db
				.select({ id: webhooks.id })
				.from(webhooks)
				.where(and(eq(webhooks.ownerUserId, target.id), eq(webhooks.enabled, true)))
				.orderBy(asc(webhooks.createdAt)),
		]);
		return c.json({
			member: toUser(target),
			dryRun: true,
			removed: false,
			revokedKeyIds: keys.map((k) => k.id),
			disabledWebhookIds: hooks.map((h) => h.id),
		});
	}

	// One batch (a transaction): mark the user removed (only while another
	// admin remains, if they are one), then disable their webhooks and end
	// their built-in sign-in sessions only if that first statement took
	// effect. Their API keys are revoked through Better Auth just after; a
	// removed user's keys are refused from this moment anyway (apps/worker/auth.ts).
	const now = Date.now();
	const removedNow = sql`exists (select 1 from users u where u.id = ${target.id} and u.removed_at = ${now})`;
	const [removedRows, hookRows] = await db.batch([
		db
			.update(users)
			.set({ removedAt: now })
			.where(
				and(
					eq(users.id, target.id),
					isNull(users.removedAt),
					target.role === "admin" ? anotherAdmin(target.id) : undefined,
				),
			)
			.returning(),
		db
			.update(webhooks)
			.set({ enabled: false, disabledReason: WEBHOOK_DISABLED_REASON })
			.where(and(eq(webhooks.ownerUserId, target.id), eq(webhooks.enabled, true), removedNow))
			.returning({ id: webhooks.id }),
		db.delete(sessions).where(and(eq(sessions.userId, target.id), removedNow)),
	]);
	const removed = removedRows[0];
	if (!removed) {
		// Removed concurrently (404), or the last admin by now.
		await memberOr404(db, target.id);
		lastAdmin();
	}
	const auth = createAuth(c.env, c.req.raw, db);
	const revokedKeyIds: string[] = [];
	for (const key of await activeKeys(db, target.id)) {
		await updateKey(auth, key, { revokedAt: now });
		revokedKeyIds.push(key.id);
	}
	const result = {
		member: toUser(removed),
		dryRun: false,
		removed: true,
		revokedKeyIds,
		disabledWebhookIds: hookRows.map((h) => h.id),
	};
	afterResponse(c, signalTeam(c.env, team.id, { type: "team.changed", teamId: team.id }));
	emitEvent(c, {
		type: "member.removed",
		teamId: team.id,
		data: {
			member: result.member,
			revokedKeyIds: result.revokedKeyIds,
			disabledWebhookIds: result.disabledWebhookIds,
		},
	});
	return c.json(result);
});
