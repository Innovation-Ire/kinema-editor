// Browse, review and organise: ls, find, video, versions, comments, comment,
// resolve, reopen, status-set, pick, variant, mkdir, mv, rm, link. JSON
// output is the API's own shapes (`{ data, nextCursor }` for lists, the
// resource wrapped by name otherwise).

import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { type Annotation, annotationSchema } from "#shared/annotations.ts";
import {
	type Breadcrumb,
	type Comment,
	type CommentExpanded,
	type DeleteResult,
	type Folder,
	type FolderExpanded,
	SEARCH_TYPES,
	type SearchHit,
	type VersionGroup,
	type Video,
	type VideoExpanded,
	WORKFLOW_STATUSES,
	type WorkflowStatus,
} from "#shared/contract.ts";
import { needsFrameRate } from "#shared/timecode.ts";
import { ApiError, type KinemaApi, listAll } from "../api.ts";
import { list, str } from "../bodies.ts";
import type { Ctx } from "../context.ts";
import { NotFoundError, UsageError } from "../errors.ts";
import { formatBytes, formatCompactDuration, formatTable, out } from "../format.ts";
import { formatClock, parseTimeArg } from "../timecode.ts";

// ---------------------------------------------------------------------------
// Shared helpers

function one(args: string[], what: string, command: string): string {
	const [value, ...extra] = args;
	if (!value) throw new UsageError(`${command} needs ${what}`, command);
	if (extra.length > 0) throw new UsageError(`unexpected arguments: ${extra.join(" ")}`, command);
	return value;
}

const path = (crumbs: Breadcrumb[]) => crumbs.map((c) => c.name).join(" / ");

/** `--if-match <etag>`: make the write conditional on the etag read earlier (412 when stale). */
export const ifMatch = (ctx: Ctx) => ({ ifMatch: str(ctx.values, "if-match") });

/** "v3", `v3 "Warm" (picked, head)`. */
export function versionLabel(v: Pick<Video, "versionNumber" | "variant" | "picked" | "isHead">): string {
	const marks = [v.picked ? "picked" : "", v.isHead ? "head" : ""].filter(Boolean);
	return `v${v.versionNumber}${v.variant ? ` "${v.variant}"` : ""}${marks.length ? ` (${marks.join(", ")})` : ""}`;
}

function videoRow(v: Video): string[] {
	const open = v.unresolvedCommentCount > 0 ? `${v.unresolvedCommentCount} open` : "";
	return [
		v.id,
		v.kind,
		v.status,
		v.workflowStatus,
		v.durationSeconds === null ? "" : formatCompactDuration(v.durationSeconds),
		`v${v.versionNumber}${v.variant ? ` ${v.variant}` : ""}`,
		open,
		v.title,
	];
}

export function moreHint(nextCursor: string | null): void {
	if (nextCursor) out(`more: --cursor ${nextCursor} (or --all)`);
}

/** Times from --at/--to; frames (mm:ss:ff) need the video's frame rate, so it is fetched only then. */
export async function timesFor(api: KinemaApi, videoId: string, inputs: string[]): Promise<number[]> {
	let frameRate: number | null | undefined;
	if (inputs.some(needsFrameRate)) frameRate = (await api.getVideo(videoId)).video.frameRate;
	return inputs.map((input) => parseTimeArg(input, frameRate));
}

export async function timeFor(api: KinemaApi, videoId: string, at: string): Promise<number> {
	return (await timesFor(api, videoId, [at]))[0] as number;
}

type Target = { type: "video"; video: Video } | { type: "folder"; folder: Folder };

/** Ids are opaque, so try a video first, then a folder. */
async function resolveTarget(api: KinemaApi, id: string): Promise<Target> {
	try {
		return { type: "video", video: (await api.getVideo(id)).video };
	} catch (error) {
		if (!(error instanceof ApiError && error.status === 404)) throw error;
	}
	try {
		return { type: "folder", folder: (await api.getFolder(id)).folder };
	} catch (error) {
		if (error instanceof ApiError && error.status === 404)
			throw new NotFoundError(`no video or folder ${id}`);
		throw error;
	}
}

// ---------------------------------------------------------------------------
// Browse

export async function ls(ctx: Ctx, args: string[]): Promise<void> {
	const [folderId, ...extra] = args;
	if (extra.length > 0) throw new UsageError(`unexpected arguments: ${extra.join(" ")}`, "ls");
	const api = await ctx.api();
	if (!folderId) {
		const res = await ctx.paged("ls", (page) => api.listFolders({ parent: "root", ...page }));
		ctx.result(res, () => {
			if (res.data.length === 0) out("(no folders)");
			for (const line of formatTable(res.data.map((f) => [f.id, "folder", `${f.name}/`]))) out(line);
			moreHint(res.nextCursor);
		});
		return;
	}
	const { folder } = await api.getFolder(folderId, ["path", "children", "videos"]);
	// The inlined lists are capped; --all reads them whole from the list endpoints.
	if (ctx.values.all === true && folder.children?.truncated) {
		const all = await listAll((cursor) => api.listFolders({ parent: folderId, limit: 200, cursor }));
		folder.children = { data: all.data, truncated: false };
	}
	if (ctx.values.all === true && folder.videos?.truncated) {
		const all = await listAll((cursor) => api.listVideos({ folder: folderId, limit: 200, cursor }));
		folder.videos = { data: all.data, truncated: false };
	}
	ctx.result({ folder }, () => printFolder(folder));
}

function printFolder(folder: FolderExpanded): void {
	out(path(folder.path ?? []) || folder.name);
	const children = folder.children?.data ?? [];
	const videos = folder.videos?.data ?? [];
	if (children.length === 0 && videos.length === 0) out("(empty)");
	for (const line of formatTable(children.map((f) => [f.id, "folder", `${f.name}/`]))) out(line);
	for (const line of formatTable(videos.map(videoRow))) out(line);
	if (folder.children?.truncated || folder.videos?.truncated)
		out("(more than shown; pass --all for everything)");
}

export async function find(ctx: Ctx, args: string[]): Promise<void> {
	const query = args.join(" ").trim();
	if (!query) throw new UsageError("find needs a query", "find");
	const types = list(ctx.values, "types");
	const bad = types?.filter((t) => !(SEARCH_TYPES as readonly string[]).includes(t)) ?? [];
	if (bad.length > 0) {
		throw new UsageError(`unknown --types ${bad.join(", ")}; expected ${SEARCH_TYPES.join(", ")}`, "find");
	}
	const api = await ctx.api();
	const res = await ctx.paged("find", (page) =>
		api.search({
			q: query,
			types: types?.join(","),
			ancestor: str(ctx.values, "folder"),
			kind: str(ctx.values, "kind"),
			...page,
		}),
	);
	ctx.result(res, () => {
		if (res.data.length === 0) out("no matches");
		for (const line of formatTable(res.data.map(hitRow))) out(line);
		moreHint(res.nextCursor);
	});
}

function hitRow(hit: SearchHit): string[] {
	// Media hits (frames, speech, shots): a time range in a clip, with what matched and how well.
	if (hit.end !== undefined) {
		const range = `${formatClock(hit.t ?? 0)}–${formatClock(hit.end)}`;
		const score = hit.score === undefined ? "" : hit.score.toFixed(3);
		return [hit.videoId ?? hit.id, range, hit.source ?? hit.type, score, hit.title, hit.shotId ?? ""];
	}
	const where = path([...hit.path, ...(hit.type === "folder" ? [] : [{ id: hit.id, name: hit.title }])]);
	const at = hit.t === null ? "" : formatClock(hit.t);
	const detail = hit.video ? `${hit.video.kind} ${hit.video.status}` : "";
	return [hit.id, hit.type, detail, at, hit.snippet ? `${where}: ${hit.snippet}` : where];
}

function printVideo(v: VideoExpanded): void {
	const size = v.width && v.height ? `${v.width}x${v.height}` : "";
	const groups = v.versions?.data ?? [];
	out(`${v.title}  (${v.id})`);
	if (v.folder) out(`  folder    ${path(v.folder.path) || v.folder.name} (${v.folder.id})`);
	out(`  kind      ${v.kind}, ${versionLabel(v)} of ${groups.length || v.versionNumber}; stack ${v.stackId}`);
	out(`  status    ${v.status}${v.errorMessage ? ` (${v.errorMessage})` : ""}; review: ${v.workflowStatus}`);
	const media = [
		v.durationSeconds === null ? "" : formatClock(v.durationSeconds),
		size,
		v.frameRate ? `${v.frameRate} fps` : "",
		v.codec ?? "",
		v.resolutionTier,
	].filter(Boolean);
	out(`  media     ${media.join(", ")}`);
	for (const file of [v.source, v.proxy]) {
		const bytes = file.sizeBytes === null ? "" : `, ${formatBytes(file.sizeBytes)}`;
		const progress =
			file.status === "uploading" && file.uploadedFraction !== null
				? `, ${Math.round(file.uploadedFraction * 100)}% via ${file.method ?? "multipart"}`
				: "";
		out(
			`  ${file.role.padEnd(8)}  ${file.status}${file.filename ? `, ${file.filename}` : ""}${bytes}${progress}`,
		);
	}
	out(`  comments  ${v.commentCount} (${v.unresolvedCommentCount} open)`);
	out(`  uploaded  by ${v.uploadedBy.name} on ${new Date(v.createdAt).toISOString().slice(0, 10)}`);
	out(`  etag      ${v.etag}`);
	if (groups.length > 1 || groups.some((g) => g.variants.length > 1)) {
		out("versions:");
		printVersions(groups, v.id);
	}
	const links = v.links?.data ?? [];
	if (links.length > 0) {
		out(v.kind === "cut" ? "edited from:" : "used in:");
		for (const line of formatTable(links.map((x) => [`  ${x.id}`, x.kind, x.status, x.title]))) out(line);
	}
}

export async function video(ctx: Ctx, args: string[]): Promise<void> {
	const id = one(args, "a video id", "video");
	const res = await (await ctx.api()).getVideo(id, { expand: ["folder", "versions", "links"] });
	ctx.result(res, () => printVideo(res.video));
}

// ---------------------------------------------------------------------------
// Versions and variants

function printVersions(groups: VersionGroup[], current?: string): void {
	const rows: string[][] = [];
	for (const g of groups) {
		for (const v of g.variants) {
			const marks = [v.picked ? "picked" : "", v.isHead ? "head" : "", v.id === current ? "this" : ""];
			rows.push([
				`  v${g.versionNumber}`,
				v.variant ? `"${v.variant}"` : "",
				v.id,
				v.status,
				marks.filter(Boolean).join(","),
				v.title,
			]);
		}
	}
	for (const line of formatTable(rows)) out(line);
}

export async function versions(ctx: Ctx, args: string[]): Promise<void> {
	const id = one(args, "a video id", "versions");
	const res = await (await ctx.api()).listVersions(id);
	ctx.result(res, () => {
		if (res.data.length === 0) out("no versions");
		printVersions(res.data, id);
	});
}

export async function pick(ctx: Ctx, args: string[]): Promise<void> {
	const id = one(args, "a video id (the variant to pick)", "pick");
	const res = await (await ctx.api()).updateVideo(id, { picked: true }, ifMatch(ctx));
	ctx.result(res, () => out(`picked ${versionLabel(res.video)} of ${res.video.title} (${res.video.id})`));
}

export async function variant(ctx: Ctx, args: string[]): Promise<void> {
	const [sub, id, ...words] = args;
	const name = words.join(" ").trim();
	if (sub !== "rename" || !id || !name) {
		throw new UsageError('usage: kinema variant rename <videoId> "<name>"', "variant");
	}
	const res = await (await ctx.api()).updateVideo(id, { variant: name }, ifMatch(ctx));
	ctx.result(res, () => out(`${res.video.title}: now ${versionLabel(res.video)} (${res.video.id})`));
}

// ---------------------------------------------------------------------------
// Review

/** Unresolved threads: open top-level comments and every reply under them. */
export function openThreads<C extends Comment>(comments: C[]): C[] {
	const open = new Set(comments.filter((c) => c.parentId === null && !c.resolved).map((c) => c.id));
	return comments.filter((c) => open.has(c.parentId ?? c.id));
}

function when(c: Comment): string {
	return c.range
		? `${formatClock(c.range.start)}-${formatClock(c.range.end)}`
		: formatClock(c.timestampSeconds);
}

function printThreads(comments: Comment[]): void {
	const roots = comments
		.filter((c) => c.parentId === null)
		.sort((a, b) => a.timestampSeconds - b.timestampSeconds);
	const orphans = comments.filter((c) => c.parentId !== null && !roots.some((r) => r.id === c.parentId));
	for (const root of [...roots, ...orphans]) {
		const state = root.resolved ? ", resolved" : "";
		const drawing = root.annotation ? " [drawing]" : "";
		out(`[${when(root)}] ${root.author.name}: ${root.text}${drawing}  (${root.id}${state})`);
		for (const reply of comments
			.filter((c) => c.parentId === root.id)
			.sort((a, b) => a.createdAt - b.createdAt)) {
			out(`    > ${reply.author.name}: ${reply.text}${reply.annotation ? " [drawing]" : ""}  (${reply.id})`);
		}
	}
}

function printTeamComments(comments: CommentExpanded[]): void {
	const rows = comments.map((c) => [
		c.id,
		c.video ? `${c.video.title} (${c.videoId})` : c.videoId,
		when(c),
		c.parentId ? "reply" : c.resolved ? "resolved" : "open",
		`${c.author.name}: ${c.text}${c.annotation ? " [drawing]" : ""}`,
	]);
	for (const line of formatTable(rows)) out(line);
}

export async function comments(ctx: Ctx, args: string[]): Promise<void> {
	const [videoId, ...extra] = args;
	if (extra.length > 0) throw new UsageError(`unexpected arguments: ${extra.join(" ")}`, "comments");
	const v = ctx.values;
	const api = await ctx.api();
	const res = await ctx.paged("comments", (page) =>
		api.listComments({
			video: videoId,
			stack: str(v, "stack"),
			// --folder means the folder and everything below it.
			ancestor: str(v, "folder"),
			status: v.open === true ? "open" : undefined,
			mentions: v["mentions-me"] === true ? "me" : undefined,
			sort: videoId ? "time" : "-created",
			expand: videoId ? undefined : ["video"],
			...page,
		}),
	);
	ctx.result(res, () => {
		if (res.data.length === 0) out("no comments");
		else if (videoId) printThreads(res.data);
		else printTeamComments(res.data);
		moreHint(res.nextCursor);
	});
}

/** `--annotation file.json` (or `-` for stdin), checked against shared/annotations.ts. */
export async function readAnnotationArg(value: string | undefined): Promise<Annotation | undefined> {
	if (value === undefined) return undefined;
	let text: string;
	if (value === "-") text = await Bun.stdin.text();
	else {
		if (!existsSync(value)) throw new UsageError(`--annotation file not found: ${value}`, "comment");
		text = readFileSync(value, "utf8");
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new UsageError(`--annotation must be JSON: ${value}`, "comment");
	}
	const result = annotationSchema.safeParse(parsed);
	if (!result.success) {
		const why = z.prettifyError(result.error).replace(/\n/g, "; ");
		throw new UsageError(`--annotation is not a valid drawing (shared/annotations.ts): ${why}`, "comment");
	}
	return result.data;
}

export async function comment(ctx: Ctx, args: string[]): Promise<void> {
	const [videoId, ...words] = args;
	if (!videoId) throw new UsageError("comment needs a video id", "comment");
	const annotationArg = str(ctx.values, "annotation");
	let text = words.join(" ");
	if (text === "-") {
		if (annotationArg === "-")
			throw new UsageError("only one of the text and --annotation can be -", "comment");
		text = await Bun.stdin.text();
	}
	text = text.trim();
	if (!text)
		throw new UsageError('comment needs text: kinema comment <videoId> --at <time> "text"', "comment");
	const at = str(ctx.values, "at");
	const to = str(ctx.values, "to");
	const parentId = str(ctx.values, "reply-to") ?? null;
	if (at === undefined && !parentId) {
		throw new UsageError("--at <time> is required (or --reply-to <commentId>)", "comment");
	}
	if (to !== undefined && at === undefined)
		throw new UsageError("--to needs --at (the range's start)", "comment");
	const annotation = await readAnnotationArg(annotationArg);
	const api = await ctx.api();
	const [start, end] = await timesFor(
		api,
		videoId,
		[at, to].filter((t): t is string => t !== undefined),
	);
	if (start !== undefined && end !== undefined && end < start) {
		throw new UsageError("--to must not be before --at", "comment");
	}
	// A reply without --at takes its parent's time (the server fills it in).
	const res = await api.createComment({
		videoId,
		text,
		...(start !== undefined ? { timestampSeconds: start } : {}),
		...(start !== undefined && end !== undefined ? { range: { start, end } } : {}),
		...(parentId ? { parentId } : {}),
		...(annotation ? { annotation } : {}),
	});
	ctx.result(res, () =>
		out(`${parentId ? "replied" : "commented"} at ${when(res.comment)} (${res.comment.id})`),
	);
}

export async function setResolved(ctx: Ctx, args: string[], resolved: boolean): Promise<void> {
	const command = resolved ? "resolve" : "reopen";
	const id = one(args, "a comment id", command);
	const res = await (await ctx.api()).updateComment(id, { resolved }, ifMatch(ctx));
	ctx.result(res, () => out(`${resolved ? "resolved" : "reopened"} ${res.comment.id}`));
}

export async function statusSet(ctx: Ctx, args: string[]): Promise<void> {
	const [id, status, ...extra] = args;
	if (!id || !status || extra.length > 0) {
		throw new UsageError(`usage: kinema status-set <videoId> <${WORKFLOW_STATUSES.join("|")}>`, "status-set");
	}
	if (!(WORKFLOW_STATUSES as readonly string[]).includes(status)) {
		throw new UsageError(`status must be one of ${WORKFLOW_STATUSES.join(", ")}`, "status-set");
	}
	const res = await (await ctx.api()).updateVideo(
		id,
		{ workflowStatus: status as WorkflowStatus },
		ifMatch(ctx),
	);
	ctx.result(res, () => out(`${res.video.title}: ${res.video.workflowStatus}`));
}

// ---------------------------------------------------------------------------
// Organise

export async function mkdir(ctx: Ctx, args: string[]): Promise<void> {
	const name = args.join(" ").trim();
	if (!name) throw new UsageError("mkdir needs a name", "mkdir");
	const api = await ctx.api();
	const { folder } = await api.createFolder({ name, parentId: str(ctx.values, "parent") ?? null });
	ctx.result({ folder }, () => out(`created folder ${folder.name} (${folder.id})`));
}

export async function mv(ctx: Ctx, args: string[]): Promise<void> {
	const id = one(args, "a video or folder id", "mv");
	const to = str(ctx.values, "to");
	if (!to) throw new UsageError("--to <folderId> is required", "mv");
	const api = await ctx.api();
	const target = await resolveTarget(api, id);
	if (target.type === "video") {
		if (to === "root") throw new UsageError("videos live in folders; --to root is for folders", "mv");
		// The whole stack (every version and variant) moves together.
		const { video } = await api.updateVideo(id, { folderId: to }, ifMatch(ctx));
		ctx.result({ type: "video", video }, () =>
			out(`moved video ${video.title} (with its versions) to ${to}`),
		);
	} else {
		const { folder } = await api.updateFolder(id, { parentId: to === "root" ? null : to }, ifMatch(ctx));
		ctx.result({ type: "folder", folder }, () => out(`moved folder ${folder.name} to ${to}`));
	}
}

function removesText(r: DeleteResult): string {
	const n = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
	return [
		r.removes.folders ? n(r.removes.folders, "folder") : "",
		n(r.removes.videos, "video"),
		n(r.removes.comments, "comment"),
		`${n(r.removes.files, "file")} (${formatBytes(r.removes.bytes)})`,
	]
		.filter(Boolean)
		.join(", ");
}

export async function rm(ctx: Ctx, args: string[]): Promise<void> {
	const id = one(args, "a video or folder id", "rm");
	const dryRun = ctx.values["dry-run"] === true;
	const stack = ctx.values["all-versions"] === true;
	const api = await ctx.api();
	const target = await resolveTarget(api, id);
	if (target.type === "folder" && stack) throw new UsageError("--all-versions is for videos", "rm");
	const label =
		target.type === "video"
			? `${stack ? "every version and variant of " : ""}video "${target.video.title}"`
			: `folder "${target.folder.name}" and everything in it`;
	const remove = (opts: { dryRun: boolean }) =>
		target.type === "video" ? api.deleteVideo(id, { stack, ...opts }) : api.deleteFolder(id, opts);
	if (dryRun || ctx.values.yes !== true) {
		const preview = await remove({ dryRun: true });
		if (!dryRun) {
			throw new UsageError(`rm would delete ${label}: ${removesText(preview)}; pass --yes to confirm`, "rm");
		}
		ctx.result({ type: target.type, ...preview }, () =>
			out(`would delete ${label}: ${removesText(preview)} (dry run; nothing changed)`),
		);
		return;
	}
	const res = await remove({ dryRun: false });
	ctx.result({ type: target.type, ...res }, () => out(`deleted ${label}: ${removesText(res)}`));
}

export async function link(ctx: Ctx, args: string[]): Promise<void> {
	const [first, ...rest] = args;
	const sub = first === "add" || first === "rm" || first === "set" ? first : null;
	const [cutId, ...otherIds] = sub ? rest : args;
	const replace = sub === "set" || (!sub && ctx.values.replace === true);
	if (!cutId || (otherIds.length === 0 && !replace)) {
		throw new UsageError("usage: kinema link add|rm|set <cutId> <rawId...>", "link");
	}
	const api = await ctx.api();
	let res = replace ? await api.setLinks(cutId, otherIds) : null;
	if (!replace) {
		for (const otherId of otherIds) {
			res = sub === "rm" ? await api.removeLink(cutId, otherId) : await api.addLink(cutId, otherId);
		}
	}
	const links = res ?? { data: [], nextCursor: null };
	ctx.result(links, () => {
		out(`${cutId} is linked to ${links.data.length} video${links.data.length === 1 ? "" : "s"}`);
		for (const line of formatTable(links.data.map((v) => [`  ${v.id}`, v.kind, v.title]))) out(line);
	});
}
