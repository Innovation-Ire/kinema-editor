// Social: the notification inbox, reactions on comments, and seen-by (who
// watched how much of a video).

import type { z } from "zod";
import type { ListResponse } from "#shared/contract.ts";
import type {
	CommentReactions,
	markReadResultSchema,
	NotificationList,
	VideoView,
} from "#shared/operations/social.ts";
import { int, list, str } from "../bodies.ts";
import type { Ctx } from "../context.ts";
import { UsageError } from "../errors.ts";
import { formatTable, out } from "../format.ts";
import { formatClock } from "../timecode.ts";
import { moreHint } from "./browse.ts";

const enc = encodeURIComponent;

const when = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");

/**
 * `kinema inbox` (unread), `--all` (read too), `--read <id...>`, `--read-all`.
 * --all means "read ones too" here, so the inbox pages with --limit/--cursor only.
 */
export async function inbox(ctx: Ctx, args: string[]): Promise<void> {
	const api = await ctx.api();
	if (ctx.values.read === true || ctx.values["read-all"] === true) {
		const all = ctx.values["read-all"] === true;
		if (!all && args.length === 0) throw new UsageError("--read needs notification ids", "inbox");
		if (all && args.length > 0) throw new UsageError("--read-all takes no ids", "inbox");
		const res = await api.call<z.infer<typeof markReadResultSchema>>("POST", "/api/notifications/read", {
			body: all ? { all: true } : { ids: args },
		});
		ctx.result(res, () => out(`marked ${res.updated} read; ${res.unreadCount} unread`));
		return;
	}
	if (args.length > 0) throw new UsageError(`unexpected arguments: ${args.join(" ")}`, "inbox");
	const limit = int(ctx.values, "limit", "inbox");
	if (limit !== undefined && (limit < 1 || limit > 200))
		throw new UsageError("--limit must be 1 to 200", "inbox");
	const res = await api.call<NotificationList>("GET", "/api/notifications", {
		query: {
			unread: ctx.values.all === true ? undefined : true,
			type: list(ctx.values, "types")?.join(","),
			limit,
			cursor: str(ctx.values, "cursor"),
		},
	});
	ctx.result(res, () => {
		out(`${res.unreadCount} unread`);
		const rows = res.data.map((n) => [
			n.readAt === null ? "*" : " ",
			n.id,
			when(n.createdAt),
			n.type,
			n.timestampSeconds === null ? "" : formatClock(n.timestampSeconds),
			n.title,
		]);
		for (const line of formatTable(rows)) out(line);
		moreHint(res.nextCursor);
	});
}

/** `kinema react <commentId> <emoji> [--rm]`: an emoji or a name (thumbsup, eyes, check...). */
export async function react(ctx: Ctx, args: string[]): Promise<void> {
	const [commentId, emoji, ...extra] = args;
	if (!commentId || !emoji) throw new UsageError("usage: kinema react <commentId> <emoji> [--rm]", "react");
	if (extra.length > 0) throw new UsageError(`unexpected arguments: ${extra.join(" ")}`, "react");
	const api = await ctx.api();
	const remove = ctx.values.rm === true;
	const res = await api.call<CommentReactions>(
		remove ? "DELETE" : "POST",
		`/api/comments/${enc(commentId)}/reactions/${enc(emoji)}`,
		// Reacting twice, or removing twice, changes nothing: safe to retry.
		{ retry: true },
	);
	ctx.result(res, () => {
		const summary = res.reactions.map((r) => `${r.emoji} ${r.count}${r.mine ? " (you)" : ""}`).join("  ");
		out(`${res.commentId}  ${summary || "(no reactions)"}`);
	});
}

/** `kinema seen <videoId> [--unseen]`: who watched how much (or who hasn't started). */
export async function seen(ctx: Ctx, args: string[]): Promise<void> {
	const [videoId, ...extra] = args;
	if (!videoId) throw new UsageError("seen needs a video id", "seen");
	if (extra.length > 0) throw new UsageError(`unexpected arguments: ${extra.join(" ")}`, "seen");
	const api = await ctx.api();
	const members = ctx.values.unseen === true ? "unseen" : undefined;
	const res = await ctx.paged("seen", (page) =>
		api.call<ListResponse<VideoView>>("GET", `/api/videos/${enc(videoId)}/views`, {
			query: { members, ...page },
		}),
	);
	ctx.result(res, () => {
		if (res.data.length === 0) out(members ? "everyone has started it" : "nobody has watched it yet");
		const rows = res.data.map((v) => [
			v.user.name,
			v.percentWatched === null ? "" : `${Math.round(v.percentWatched * 100)}%`,
			v.completed ? "completed" : "",
			v.watchedRanges.map((r) => `${formatClock(r.start)}–${formatClock(r.end)}`).join(" "),
			v.lastSeenAt === null ? "never" : `last ${when(v.lastSeenAt)}`,
		]);
		for (const line of formatTable(rows)) out(line);
		moreHint(res.nextCursor);
	});
}
