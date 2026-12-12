// Who may see which event, and how an `events` row becomes a KinemaEvent.
// One rule for polling, the SSE stream and webhook deliveries:
//   1. the principal holds the read scope for the event's area, and
//   2. the event's folder/video kind passes the key's constraints
//      (principalCanSeeResource, implemented by the auth workstream).
// Key events additionally go only to admins and the key's owner; invite
// events only to admins.
// The DB column is project_id; the API calls it folderId.
import type { EventType, KinemaEvent, Scope } from "#shared/api.ts";
import type { VideoKind } from "#shared/contract.ts";
import { principalCanSeeResource } from "../api/key-scope.ts";
import { loadUsersById, toUserSummary } from "../api/mappers.ts";
import type { Db, UserRow } from "../db/client.ts";
import type { events } from "../db/schema.ts";
import type { Principal } from "../http.ts";

export type EventRow = typeof events.$inferSelect;

/**
 * Internal field kept in `events.data` so visibility by video kind still works
 * after the video is deleted. Stripped before an event leaves the Worker.
 */
export const VIDEO_KIND_FIELD = "_videoKind";

const READ_SCOPE_BY_AREA: Record<string, Scope> = {
	team: "team:read",
	folder: "folders:read",
	video: "videos:read",
	comment: "comments:read",
	member: "team:read",
	key: "keys:manage",
	notification: "notifications:read",
	file: "videos:read",
	clip: "media:export",
	select: "selects:read",
	stringout: "selects:read",
	collection: "collections:read",
};

/** The read scope an event's area needs, e.g. comment.created -> comments:read. */
export function readScopeFor(type: string): Scope | null {
	const area = type.split(".")[0] ?? "";
	return READ_SCOPE_BY_AREA[area] ?? null;
}

function videoKindOf(row: EventRow): VideoKind | null {
	const kind = row.data[VIDEO_KIND_FIELD];
	return kind === "cut" || kind === "raw" ? kind : null;
}

function keyOwnerOf(row: EventRow): string | null {
	const key = row.data.key as { owner?: { id?: unknown } } | undefined;
	return typeof key?.owner?.id === "string" ? key.owner.id : null;
}

/** Scope and role rules that need no database lookup. */
function passesScopes(principal: Principal, row: EventRow): boolean {
	const scope = readScopeFor(row.type);
	if (!scope || !principal.effectiveScopes.has(scope)) return false;
	if (row.type.startsWith("key.")) {
		return principal.user.role === "admin" || keyOwnerOf(row) === principal.user.id;
	}
	// Pending invites name people who aren't members yet: admins only.
	if (row.type.startsWith("member.invite.")) return principal.user.role === "admin";
	// A notification is for its recipient only (apps/worker/notify/fanout.ts).
	if (row.type.startsWith("notification.")) return row.data.recipientId === principal.user.id;
	return true;
}

/**
 * Filters rows to what `principal` may see. Resource checks are deduplicated
 * by (folder, video kind), so a page of 200 events costs a handful of lookups.
 */
export async function filterVisible(
	db: Db,
	principal: Principal,
	rows: readonly EventRow[],
): Promise<EventRow[]> {
	const checks = new Map<string, Promise<boolean>>();
	const verdicts = await Promise.all(
		rows.map((row) => {
			if (!passesScopes(principal, row)) return false;
			const videoKind = videoKindOf(row);
			const cacheKey = `${row.projectId ?? ""}|${videoKind ?? ""}`;
			let check = checks.get(cacheKey);
			if (!check) {
				check = principalCanSeeResource(db, principal, { projectId: row.projectId, videoKind }).catch(
					(error: unknown) => {
						console.error("events: visibility check failed", error);
						return false; // fail closed
					},
				);
				checks.set(cacheKey, check);
			}
			return check;
		}),
	);
	return rows.filter((_, i) => verdicts[i]);
}

export async function isEventVisible(db: Db, principal: Principal, row: EventRow): Promise<boolean> {
	return (await filterVisible(db, principal, [row])).length === 1;
}

/**
 * Rows -> the public KinemaEvent shape, with actors loaded in one query
 * (none when the caller loaded them, `actors`). Keeps order.
 */
export async function toKinemaEvents(
	db: Db,
	rows: readonly EventRow[],
	actors?: ReadonlyMap<string, UserRow>,
): Promise<KinemaEvent[]> {
	const actorIds = rows.map((r) => r.actorUserId).filter((id): id is string => !!id);
	const usersById = actors ?? (actorIds.length > 0 ? await loadUsersById(db, actorIds) : new Map());
	return rows.map((row) => {
		const { [VIDEO_KIND_FIELD]: _internal, ...data } = row.data;
		const actorRow = row.actorUserId ? usersById.get(row.actorUserId) : undefined;
		return {
			id: row.id,
			type: row.type as EventType,
			createdAt: row.createdAt,
			teamId: row.teamId,
			folderId: row.projectId,
			videoId: row.videoId,
			commentId: row.commentId,
			actor: actorRow ? { user: toUserSummary(actorRow), keyId: row.actorKeyId } : null,
			data: data as KinemaEvent["data"],
		};
	});
}
