// @mentions in comment text.
//
// Rule: "@" (at the start or after a character that isn't a letter, digit or
// one of _ . + -, so emails don't count) followed by a team member's full name
// or the local part of their email, ignoring case, and then the end of the
// text or a character that isn't a letter, digit or _. The longest handle
// wins ("@Ada Lovelace" beats "@ada"). A handle shared by several current
// members (two people named "Sam", or one's name equal to another's email
// prefix) is ambiguous and mentions no one: use the email prefix instead.
// Removed members can't be mentioned. Same handles as GET /comments?mentions=.
//
// Resolved user ids are stored per comment (comment_mentions) by the event
// hook in fanout.ts when a comment is created or edited. hydrateComments
// (apps/worker/api/mappers.ts) shows the stored set when it matches the current
// text and resolves the text again otherwise (a comment just posted, an
// edited one, or one from before this table existed).
import { eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import type { Comment, UserSummary } from "#shared/contract.ts";
import { chunk, runBatch } from "../api/access.ts";
import type { CommentRow, Db, UserRow } from "../db/client.ts";
import { commentMentions } from "../db/schema/social.ts";
import { users } from "../db/schema.ts";

export type Member = Pick<UserRow, "id" | "name" | "email">;

/** Handles for a member: full name (spaces collapsed) and email local part, lower-cased. */
export function handlesOf(member: Member): string[] {
	const name = member.name.trim().replace(/\s+/g, " ").toLowerCase();
	const local = (member.email.split("@")[0] ?? "").trim().toLowerCase();
	return [...new Set([name, local].filter((h) => h.length > 0))];
}

const BEFORE_AT = /[\p{L}\p{N}_.+-]/u;
const HANDLE_CHAR = /[\p{L}\p{N}_]/u;

export type ParsedMentions = {
	/** Mentioned user ids, in order of first appearance. */
	userIds: string[];
	/** Handles that matched several members (as written after "@", lower-cased). */
	ambiguous: string[];
};

export function parseMentions(text: string, members: readonly Member[]): ParsedMentions {
	const owners = new Map<string, Set<string>>();
	for (const member of members) {
		for (const handle of handlesOf(member)) {
			const set = owners.get(handle) ?? new Set<string>();
			set.add(member.id);
			owners.set(handle, set);
		}
	}
	const handles = [...owners.keys()].sort((a, b) => b.length - a.length);
	const lower = text.toLowerCase();
	const userIds: string[] = [];
	const ambiguous: string[] = [];
	for (let at = lower.indexOf("@"); at !== -1; at = lower.indexOf("@", at + 1)) {
		const before = at > 0 ? text[at - 1] : undefined;
		if (before !== undefined && BEFORE_AT.test(before)) continue;
		const rest = lower.slice(at + 1);
		const handle = handles.find((h) => {
			if (!rest.startsWith(h)) return false;
			const next = rest[h.length];
			return next === undefined || !HANDLE_CHAR.test(next);
		});
		if (!handle) continue;
		const ids = [...(owners.get(handle) ?? [])];
		if (ids.length > 1) {
			if (!ambiguous.includes(handle)) ambiguous.push(handle);
			continue;
		}
		const [id] = ids;
		if (id && !userIds.includes(id)) userIds.push(id);
	}
	return { userIds, ambiguous };
}

/** Current (not removed) members. Kinema has one team: every user is a member. */
export function loadMembers(db: Db) {
	// A query, not a promise: await it, or put it in a db.batch.
	return db.select().from(users).where(isNull(users.removedAt));
}

function summaryOf(row: UserRow): UserSummary {
	return { id: row.id, name: row.name, email: row.email, avatarUrl: row.avatarUrl };
}

/** The text version stored mentions belong to. */
export function textVersion(row: Pick<CommentRow, "editedAt" | "createdAt">): number {
	return row.editedAt ?? row.createdAt;
}

/**
 * Mentions for each comment row, in the rows' order (one array per row, so
 * two versions of the same comment, as a PATCH hydrates them, stay apart).
 * Stored rows for the row's current text when there are some; else the text
 * resolved against the current members (loaded once, only if needed).
 */
export async function loadCommentMentions(db: Db, rows: readonly CommentRow[]): Promise<UserSummary[][]> {
	const withAt = rows.filter((row) => row.text.includes("@"));
	if (withAt.length === 0) return rows.map(() => []);
	const found: StoredMention[] = [];
	for (const part of chunk([...new Set(withAt.map((row) => row.id))])) {
		found.push(...(await storedMentionsQuery(db, part)));
	}
	return mentionsFromStored(db, rows, found);
}

export type StoredMention = { commentId: string; textAt: number; position: number; user: UserRow };

/** Stored mention rows (with their users) for comment ids: a list, or a `select` of ids. */
export function storedMentionsQuery(db: Db, commentIds: readonly string[] | SQL) {
	return db
		.select({
			commentId: commentMentions.commentId,
			textAt: commentMentions.textAt,
			position: commentMentions.position,
			user: users,
		})
		.from(commentMentions)
		.innerJoin(users, eq(users.id, commentMentions.userId))
		.where(
			Array.isArray(commentIds)
				? inArray(commentMentions.commentId, commentIds)
				: sql`${commentMentions.commentId} in (${commentIds})`,
		);
}

/** loadCommentMentions' result from stored rows already loaded (storedMentionsQuery). */
export async function mentionsFromStored(
	db: Db,
	rows: readonly CommentRow[],
	found: readonly StoredMention[],
): Promise<UserSummary[][]> {
	const stored = new Map<string, StoredMention[]>();
	for (const row of found) {
		const list = stored.get(row.commentId) ?? [];
		list.push(row);
		stored.set(row.commentId, list);
	}
	let members: UserRow[] | null = null;
	const out: UserSummary[][] = [];
	for (const row of rows) {
		if (!row.text.includes("@")) {
			out.push([]);
			continue;
		}
		const version = textVersion(row);
		const current = (stored.get(row.id) ?? []).filter((m) => m.textAt === version);
		if (current.length > 0) {
			out.push(current.sort((a, b) => a.position - b.position).map((m) => summaryOf(m.user)));
			continue;
		}
		members ??= await loadMembers(db);
		const byId = new Map(members.map((m) => [m.id, m]));
		out.push(
			parseMentions(row.text, members).userIds.flatMap((id) => {
				const member = byId.get(id);
				return member ? [summaryOf(member)] : [];
			}),
		);
	}
	return out;
}

/** Replaces a comment's stored mentions with the ones its (hydrated) shape carries. */
export async function storeMentions(db: Db, comment: Comment, now = Date.now()): Promise<void> {
	const textAt = comment.editedAt ?? comment.createdAt;
	await runBatch(db, [
		db.delete(commentMentions).where(eq(commentMentions.commentId, comment.id)),
		...chunk(comment.mentions, 15).map((part, i) =>
			db.insert(commentMentions).values(
				part.map((user, j) => ({
					commentId: comment.id,
					userId: user.id,
					position: i * 15 + j,
					textAt,
					createdAt: now,
				})),
			),
		),
	]);
}
