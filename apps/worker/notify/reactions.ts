// Emoji reactions on comments: validating the emoji and aggregating counts.
import { eq, inArray, type SQL, sql } from "drizzle-orm";
import type { UserSummary } from "#shared/contract.ts";
import { type CommentReactions, REACTION_SET, type ReactionSummary } from "#shared/operations/social.ts";
import { chunk } from "../api/access.ts";
import type { Db } from "../db/client.ts";
import { commentReactions } from "../db/schema/social.ts";
import { users } from "../db/schema.ts";

const USERS_PER_EMOJI = 20;

const BY_NAME = new Map<string, string>(
	REACTION_SET.flatMap((r) => r.names.map((name): [string, string] => [name, r.emoji])),
);
/** "❤" without the emoji presentation selector is the same reaction as "❤️". */
const CANONICAL = new Map<string, string>(
	REACTION_SET.map((r): [string, string] => [r.emoji.replace(/️/g, ""), r.emoji]),
);

const PICTOGRAPHIC = /\p{Extended_Pictographic}/u;
const REGIONAL_PAIR = /^[\u{1F1E6}-\u{1F1FF}]{2}$/u;
const KEYCAP = /^[0-9#*]️?⃣$/u;
const ALLOWED_CHARS =
	/^(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Emoji_Component}|\u200D|\uFE0F|\u20E3)+$/u;

let segmenter: Intl.Segmenter | null = null;

function graphemes(value: string): number {
	segmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
	let n = 0;
	for (const _ of segmenter.segment(value)) n++;
	return n;
}

/** The stored form of a reaction (a name from REACTION_SET, or one emoji), or null if it isn't one. */
export function normalizeEmoji(raw: string): string | null {
	const value = raw.trim().normalize("NFC");
	if (value.length === 0 || value.length > 32) return null;
	const named = BY_NAME.get(value.toLowerCase().replace(/^:|:$/g, ""));
	if (named) return named;
	const canonical = CANONICAL.get(value.replace(/️/g, ""));
	if (canonical) return canonical;
	if (graphemes(value) !== 1) return null;
	if (REGIONAL_PAIR.test(value) || KEYCAP.test(value)) return value;
	return PICTOGRAPHIC.test(value) && ALLOWED_CHARS.test(value) ? value : null;
}

/** Reactions per comment (comments without any are absent), in first-use order (insertion order). */
export async function loadReactions(
	db: Db,
	commentIds: readonly string[],
	viewerId: string,
): Promise<Map<string, CommentReactions>> {
	const parts = await Promise.all(
		chunk([...new Set(commentIds)]).map((part) =>
			reactionRowsQuery(db, inArray(commentReactions.commentId, part)),
		),
	);
	return reactionsFromRows(parts.flat(), viewerId);
}

/** Reaction rows (oldest first) with their users, in one query: `where` picks the reactions. */
export function reactionRowsQuery(db: Db, where: SQL) {
	return db
		.select({
			commentId: commentReactions.commentId,
			emoji: commentReactions.emoji,
			userId: commentReactions.userId,
			user: users,
		})
		.from(commentReactions)
		.leftJoin(users, eq(users.id, commentReactions.userId))
		.where(where)
		.orderBy(sql`${commentReactions}.rowid`);
}

/** loadReactions' result from reactionRowsQuery's rows. */
export function reactionsFromRows(
	rows: Awaited<ReturnType<typeof reactionRowsQuery>>,
	viewerId: string,
): Map<string, CommentReactions> {
	const people = new Map<string, UserSummary>();
	for (const { user: u } of rows) {
		if (u) people.set(u.id, { id: u.id, name: u.name, email: u.email, avatarUrl: u.avatarUrl });
	}
	const out = new Map<string, CommentReactions>();
	for (const row of rows) {
		const entry = out.get(row.commentId) ?? { commentId: row.commentId, reactions: [] };
		out.set(row.commentId, entry);
		let summary: ReactionSummary | undefined = entry.reactions.find((r) => r.emoji === row.emoji);
		if (!summary) {
			summary = { emoji: row.emoji, count: 0, mine: false, users: [] };
			entry.reactions.push(summary);
		}
		summary.count++;
		if (row.userId === viewerId) summary.mine = true;
		const person = people.get(row.userId);
		if (person && summary.users.length < USERS_PER_EMOJI) summary.users.push(person);
	}
	return out;
}
