// The media index: a video's shots (with the tags and people set by hand) and
// its search index status (shots, frames, transcript), rebuilt on demand.

import type { ListResponse } from "#shared/contract.ts";
import { editShotTagsBody, type MediaIndex, type Shot } from "#shared/operations/media-index.ts";
import { list, str, validated } from "../bodies.ts";
import type { Ctx } from "../context.ts";
import { UsageError } from "../errors.ts";
import { formatTable, out } from "../format.ts";
import { formatClock } from "../timecode.ts";
import { moreHint } from "./browse.ts";

const enc = encodeURIComponent;

function shotRow(s: Shot): string[] {
	return [
		s.id,
		`#${s.index}`,
		`${formatClock(s.start)}–${formatClock(s.end)}`,
		s.tags.join(","),
		s.people.length > 0 ? `people: ${s.people.join(",")}` : "",
		s.autoTags.length > 0 ? `(${s.autoTags.slice(0, 3).join(", ")})` : "",
	];
}

/**
 * `kinema shots <videoId>` lists; `kinema shots show <shotId>` reads one;
 * `kinema shots tag <shotId> [--add a,b] [--rm c] [--add-people x] [--rm-people y]`
 * adds and removes names by difference (PATCH /shots/:shotId/tags), so
 * concurrent taggers don't overwrite each other. --video is accepted and
 * ignored (it was needed before shots could be read by id).
 */
export async function shots(ctx: Ctx, args: string[]): Promise<void> {
	const api = await ctx.api();
	if (args[0] === "show") {
		const [, shotId, ...extra] = args;
		if (!shotId || extra.length > 0) throw new UsageError("usage: kinema shots show <shotId>", "shots");
		const res = await api.call<{ shot: Shot }>("GET", `/api/shots/${enc(shotId)}`);
		ctx.result(res, () => {
			for (const line of formatTable([shotRow(res.shot)])) out(line);
			out(`  video ${res.shot.videoId}  etag ${res.shot.etag}`);
		});
		return;
	}
	if (args[0] === "tag") {
		const [, shotId, ...extra] = args;
		const body = {
			addTags: list(ctx.values, "add"),
			removeTags: list(ctx.values, "rm"),
			addPeople: list(ctx.values, "add-people"),
			removePeople: list(ctx.values, "rm-people"),
		};
		if (!shotId || extra.length > 0 || Object.values(body).every((v) => v === undefined)) {
			throw new UsageError(
				"usage: kinema shots tag <shotId> [--add a,b] [--rm c] [--add-people x] [--rm-people y]",
				"shots",
			);
		}
		const res = await api.call<{ shot: Shot }>("PATCH", `/api/shots/${enc(shotId)}/tags`, {
			body: validated(editShotTagsBody, body, "shots"),
			ifMatch: str(ctx.values, "if-match"),
		});
		ctx.result(res, () => {
			out(`${res.shot.id}  tags: ${res.shot.tags.join(", ") || "(none)"}`);
			if (res.shot.people.length > 0) out(`  people: ${res.shot.people.join(", ")}`);
		});
		return;
	}
	const [videoId, ...extra] = args;
	if (!videoId) throw new UsageError("shots needs a video id", "shots");
	if (extra.length > 0) throw new UsageError(`unexpected arguments: ${extra.join(" ")}`, "shots");
	const res = await ctx.paged("shots", (page) =>
		api.call<ListResponse<Shot>>("GET", `/api/videos/${enc(videoId)}/shots`, { query: page }),
	);
	ctx.result(res, () => {
		if (res.data.length === 0) out(`no shots yet (kinema index ${videoId} says why)`);
		for (const line of formatTable(res.data.map(shotRow))) out(line);
		moreHint(res.nextCursor);
	});
}

function printIndex(i: MediaIndex): void {
	const stale = i.indexVersion !== null && i.indexVersion < i.currentIndexVersion ? " (older pipeline)" : "";
	out(`${i.videoId}  ${i.status}${stale}`);
	for (const step of ["shots", "frames", "transcript"] as const) {
		const count = step === "transcript" ? i.counts.transcriptChunks : i.counts[step];
		out(`  ${step.padEnd(10)}  ${i.steps[step].padEnd(11)}  ${count}`);
	}
	if (i.error) out(`  error: ${i.error}`);
}

/** `kinema index <videoId> [--rebuild]`: the search index status, or queue a rebuild. */
export async function indexCommand(ctx: Ctx, args: string[]): Promise<void> {
	const [videoId, ...extra] = args;
	if (!videoId) throw new UsageError("index needs a video id", "index");
	if (extra.length > 0) throw new UsageError(`unexpected arguments: ${extra.join(" ")}`, "index");
	const api = await ctx.api();
	const res =
		ctx.values.rebuild === true
			? await api.call<{ index: MediaIndex }>("POST", `/api/videos/${enc(videoId)}/index`, {
					body: { requestShots: true },
				})
			: await api.call<{ index: MediaIndex }>("GET", `/api/videos/${enc(videoId)}/index`);
	ctx.result(res, () => printIndex(res.index));
}
