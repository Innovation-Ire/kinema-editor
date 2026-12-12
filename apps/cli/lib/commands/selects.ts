// Selects, stringouts and collections. A select is a named range of one video;
// a stringout is an ordered list of selects, exportable for an NLE; a
// collection is a saved group of videos, manual or smart (a stored GET /videos
// query). JSON output is the API's own shapes.

import type { ListResponse, Video } from "#shared/contract.ts";
import {
	COLLECTION_KINDS,
	COLLECTION_SORTS,
	type Collection,
	createCollectionBody,
	createSelectBody,
	createStringoutBody,
	SELECT_COLORS,
	SELECT_SORTS,
	type Select,
	type SelectDeleteResult,
	type SelectExpanded,
	STRINGOUT_SORTS,
	type Stringout,
	TIMELINE_FORMATS,
	updateSelectBody,
} from "#shared/schemas/selects.ts";
import type { KinemaApi } from "../api.ts";
import { list, str, validated } from "../bodies.ts";
import type { Ctx } from "../context.ts";
import { UsageError } from "../errors.ts";
import { formatCompactDuration, formatTable, out } from "../format.ts";
import { formatClock } from "../timecode.ts";
import { moreHint, timesFor } from "./browse.ts";
import { choice, emitTimeline, getText } from "./exports.ts";

const enc = encodeURIComponent;

function usage(command: string, text: string): never {
	throw new UsageError(`usage: ${text}`, command);
}

function noExtra(extra: string[], command: string): void {
	if (extra.length > 0) throw new UsageError(`unexpected arguments: ${extra.join(" ")}`, command);
}

/** --folder for list filters: that folder and everything below it. */
const ancestorOf = (ctx: Ctx) => str(ctx.values, "folder");

// ---------------------------------------------------------------------------
// selects

function selectRow(s: SelectExpanded): string[] {
	return [
		s.id,
		`${formatClock(s.start)}–${formatClock(s.end)}`,
		s.color ?? "",
		s.tags.join(","),
		s.name,
		s.video ? `(${s.video.title})` : s.videoId,
	];
}

async function getSelect(api: KinemaApi, selectId: string): Promise<Select> {
	return (await api.call<{ select: Select }>("GET", `/api/selects/${enc(selectId)}`)).select;
}

/** `kinema selects [ls|add|rm|tag]`; plain `kinema selects` lists. */
export async function selects(ctx: Ctx, args: string[]): Promise<void> {
	const [sub = "ls", ...rest] = args;
	const api = await ctx.api();
	switch (sub) {
		case "ls": {
			noExtra(rest, "selects");
			const res = await ctx.paged("selects", (page) =>
				api.call<ListResponse<SelectExpanded>>("GET", "/api/selects", {
					query: {
						video: str(ctx.values, "video"),
						stack: str(ctx.values, "stack"),
						ancestor: ancestorOf(ctx),
						tag: list(ctx.values, "tag")?.join(","),
						kind: str(ctx.values, "kind"),
						color: choice(ctx, "color", SELECT_COLORS, "selects"),
						q: str(ctx.values, "search"),
						createdBy: ctx.values.mine === true ? "me" : undefined,
						sort: choice(ctx, "sort", SELECT_SORTS, "selects"),
						expand: "video",
						...page,
					},
				}),
			);
			ctx.result(res, () => {
				if (res.data.length === 0) out("no selects");
				for (const line of formatTable(res.data.map(selectRow))) out(line);
				moreHint(res.nextCursor);
			});
			return;
		}
		case "add": {
			const [videoId, ...extra] = rest;
			if (!videoId) usage("selects", "kinema selects add <videoId> --in <time> --out <time> [--name n]");
			noExtra(extra, "selects");
			const inAt = str(ctx.values, "in");
			const outAt = str(ctx.values, "out");
			if (inAt === undefined || outAt === undefined) {
				throw new UsageError("--in <time> and --out <time> are required", "selects");
			}
			const [start, end] = await timesFor(api, videoId, [inAt, outAt]);
			const body = validated(
				createSelectBody,
				{
					videoId,
					start,
					end,
					name: str(ctx.values, "name"),
					note: str(ctx.values, "note"),
					tags: list(ctx.values, "tag"),
					color: choice(ctx, "color", SELECT_COLORS, "selects"),
				},
				"selects",
			);
			const res = await api.call<{ select: Select }>("POST", "/api/selects", { body });
			ctx.result(res, () => out(formatTable([selectRow(res.select)])[0] ?? ""));
			return;
		}
		case "rm": {
			const [selectId, ...extra] = rest;
			if (!selectId) usage("selects", "kinema selects rm <selectId> [--dry-run] [--yes]");
			noExtra(extra, "selects");
			const remove = (dryRun: boolean) =>
				api.call<SelectDeleteResult>("DELETE", `/api/selects/${enc(selectId)}`, {
					query: { dryRun: dryRun || undefined },
					retry: dryRun,
				});
			const preview = await remove(true);
			const items = `${preview.removesItems} stringout item${preview.removesItems === 1 ? "" : "s"}`;
			if (ctx.values["dry-run"] === true) {
				ctx.result(preview, () => out(`would delete select ${selectId} and ${items} (dry run)`));
				return;
			}
			// A select in stringouts takes their items with it: that needs --yes.
			if (preview.removesItems > 0 && ctx.values.yes !== true) {
				throw new UsageError(
					`deleting ${selectId} also removes ${items} (${preview.stringoutIds.join(", ")}); pass --yes to confirm`,
					"selects",
				);
			}
			const res = await remove(false);
			ctx.result(res, () => out(`deleted select ${selectId}${res.removesItems > 0 ? ` and ${items}` : ""}`));
			return;
		}
		case "tag": {
			const [selectId, ...positional] = rest;
			const add = [...(list(ctx.values, "add") ?? []), ...positional];
			const remove = list(ctx.values, "rm") ?? [];
			if (!selectId || (add.length === 0 && remove.length === 0)) {
				usage("selects", "kinema selects tag <selectId> [tag...] [--add a,b] [--rm c]");
			}
			const current = await getSelect(api, selectId);
			const drop = new Set(remove.map((t) => t.toLowerCase()));
			const tags = [...current.tags, ...add].filter((t) => !drop.has(t.toLowerCase()));
			const body = validated(updateSelectBody, { tags }, "selects");
			// Conditional on what was just read, so a concurrent edit isn't overwritten (exit 5 instead).
			const res = await api.call<{ select: Select }>("PATCH", `/api/selects/${enc(selectId)}`, {
				body,
				ifMatch: str(ctx.values, "if-match") ?? current.etag,
			});
			ctx.result(res, () => out(`${res.select.id}  tags: ${res.select.tags.join(", ") || "(none)"}`));
			return;
		}
		default:
			usage("selects", "kinema selects ls|add|rm|tag ...");
	}
}

// ---------------------------------------------------------------------------
// stringouts

async function getStringout(api: KinemaApi, id: string): Promise<Stringout> {
	return (await api.call<{ stringout: Stringout }>("GET", `/api/stringouts/${enc(id)}`)).stringout;
}

function printStringout(s: Stringout): void {
	out(`${s.name}  (${s.id})  ${s.itemCount} items, ${formatCompactDuration(s.durationSeconds)}`);
	if (s.hiddenItemCount > 0) out(`  ${s.hiddenItemCount} items outside your key's folders are left out`);
	if (s.missingItemCount > 0) out(`  ${s.missingItemCount} items lost their select or video`);
	const rows = (s.items ?? []).map((i) => [
		`  ${i.position}`,
		i.selectId,
		`${formatClock(i.select.start)}–${formatClock(i.select.end)}`,
		i.select.name,
		i.note ?? "",
	]);
	for (const line of formatTable(rows)) out(line);
	out(`  etag ${s.etag}`);
}

/** `kinema stringout ls|show|new|add|order|export`. */
export async function stringout(ctx: Ctx, args: string[]): Promise<void> {
	const [sub = "ls", ...rest] = args;
	const api = await ctx.api();
	switch (sub) {
		case "ls": {
			noExtra(rest, "stringout");
			const res = await ctx.paged("stringout", (page) =>
				api.call<ListResponse<Stringout>>("GET", "/api/stringouts", {
					query: {
						ancestor: ancestorOf(ctx),
						q: str(ctx.values, "search"),
						createdBy: ctx.values.mine === true ? "me" : undefined,
						sort: choice(ctx, "sort", STRINGOUT_SORTS, "stringout"),
						...page,
					},
				}),
			);
			ctx.result(res, () => {
				if (res.data.length === 0) out("no stringouts");
				const rows = res.data.map((s) => [
					s.id,
					`${s.itemCount} items`,
					formatCompactDuration(s.durationSeconds),
					s.name,
				]);
				for (const line of formatTable(rows)) out(line);
				moreHint(res.nextCursor);
			});
			return;
		}
		case "show": {
			const [id, ...extra] = rest;
			if (!id) usage("stringout", "kinema stringout show <stringoutId>");
			noExtra(extra, "stringout");
			const s = await getStringout(api, id);
			ctx.result({ stringout: s }, () => printStringout(s));
			return;
		}
		case "new": {
			const [name, ...selectIds] = rest;
			if (!name) usage("stringout", 'kinema stringout new "<name>" [selectId...] [--folder <id>]');
			const body = validated(
				createStringoutBody,
				{
					name,
					description: str(ctx.values, "description"),
					folderId: str(ctx.values, "folder"),
					items: selectIds.length > 0 ? selectIds.map((selectId) => ({ selectId })) : undefined,
				},
				"stringout",
			);
			const res = await api.call<{ stringout: Stringout }>("POST", "/api/stringouts", { body });
			ctx.result(res, () => printStringout(res.stringout));
			return;
		}
		case "add": {
			const [id, ...selectIds] = rest;
			if (!id || selectIds.length === 0) {
				usage("stringout", "kinema stringout add <stringoutId> <selectId...> [--at <position>]");
			}
			const at = str(ctx.values, "at");
			if (at !== undefined && !/^\d+$/.test(at)) {
				throw new UsageError("--at is a position: 0 is the start", "stringout");
			}
			const res = await api.call<{ stringout: Stringout }>("POST", `/api/stringouts/${enc(id)}/items`, {
				body: {
					items: selectIds.map((selectId) => ({ selectId })),
					...(at === undefined ? {} : { at: Number(at) }),
				},
			});
			ctx.result(res, () => printStringout(res.stringout));
			return;
		}
		case "order": {
			const [id, ...selectIds] = rest;
			if (!id) usage("stringout", "kinema stringout order <stringoutId> <selectId...>");
			// The complete new order. Each select keeps the stringout note it had (first unused match).
			const current = await getStringout(api, id);
			const pool = [...(current.items ?? [])];
			const items = selectIds.map((selectId) => {
				const i = pool.findIndex((item) => item.selectId === selectId);
				const note = i >= 0 ? (pool.splice(i, 1)[0]?.note ?? null) : null;
				return note === null ? { selectId } : { selectId, note };
			});
			const res = await api.call<{ stringout: Stringout }>("PUT", `/api/stringouts/${enc(id)}/items`, {
				body: { items },
				ifMatch: str(ctx.values, "if-match") ?? current.etag,
			});
			ctx.result(res, () => printStringout(res.stringout));
			return;
		}
		case "export": {
			const [id, ...extra] = rest;
			if (!id) usage("stringout", "kinema stringout export <stringoutId> [--format otio|edl|csv] [-o file]");
			noExtra(extra, "stringout");
			const format = choice(ctx, "format", TIMELINE_FORMATS, "stringout") ?? "otio";
			const res = await getText(api, `/stringouts/${enc(id)}/timeline`, { format });
			await emitTimeline(ctx, res, format, str(ctx.values, "out"), `${id}.${format}`);
			return;
		}
		default:
			usage("stringout", "kinema stringout ls|show|new|add|order|export ...");
	}
}

// ---------------------------------------------------------------------------
// collections

function printCollection(c: Collection): void {
	const size = c.kind === "smart" ? `filter ${JSON.stringify(c.filter)}` : `${c.videoCount ?? 0} videos`;
	out(`${c.name}  (${c.id})  ${c.kind}, ${size}`);
	if (c.hiddenVideoCount > 0) out(`  ${c.hiddenVideoCount} videos outside your key's folders are left out`);
}

/** `kinema collection ls|new|add|rm|videos`. */
export async function collection(ctx: Ctx, args: string[]): Promise<void> {
	const [sub = "ls", ...rest] = args;
	const api = await ctx.api();
	switch (sub) {
		case "ls": {
			noExtra(rest, "collection");
			const res = await ctx.paged("collection", (page) =>
				api.call<ListResponse<Collection>>("GET", "/api/collections", {
					query: {
						ancestor: ancestorOf(ctx),
						kind: choice(ctx, "kind", COLLECTION_KINDS, "collection"),
						q: str(ctx.values, "search"),
						createdBy: ctx.values.mine === true ? "me" : undefined,
						sort: choice(ctx, "sort", COLLECTION_SORTS, "collection"),
						...page,
					},
				}),
			);
			ctx.result(res, () => {
				if (res.data.length === 0) out("no collections");
				const rows = res.data.map((c) => [
					c.id,
					c.kind,
					c.kind === "smart" ? "live" : `${c.videoCount ?? 0} videos`,
					c.name,
				]);
				for (const line of formatTable(rows)) out(line);
				moreHint(res.nextCursor);
			});
			return;
		}
		case "new": {
			const [name, ...videoIds] = rest;
			const smart = str(ctx.values, "smart");
			const manual = ctx.values.manual === true;
			// Exactly one of --smart and --manual.
			if (!name || (smart !== undefined) === manual) {
				usage(
					"collection",
					"kinema collection new \"<name>\" --smart '<filter json>' | --manual [videoId...]",
				);
			}
			if (smart !== undefined && videoIds.length > 0) {
				throw new UsageError("a smart collection takes no video ids; its filter picks them", "collection");
			}
			let filter: unknown;
			if (smart !== undefined) {
				try {
					filter = JSON.parse(smart);
				} catch (error) {
					throw new UsageError(`--smart is not JSON: ${(error as Error).message}`, "collection");
				}
			}
			const common = {
				name,
				description: str(ctx.values, "description"),
				folderId: str(ctx.values, "folder"),
			};
			const body = validated(
				createCollectionBody,
				smart !== undefined
					? { kind: "smart", ...common, filter }
					: { kind: "manual", ...common, ...(videoIds.length > 0 ? { videoIds } : {}) },
				"collection",
			);
			const res = await api.call<{ collection: Collection }>("POST", "/api/collections", { body });
			ctx.result(res, () => printCollection(res.collection));
			return;
		}
		case "add":
		case "rm": {
			const [id, ...videoIds] = rest;
			if (!id || videoIds.length === 0)
				usage("collection", `kinema collection ${sub} <collectionId> <videoId...>`);
			const res = await api.call<{ collection: Collection }>("POST", `/api/collections/${enc(id)}/videos`, {
				body: sub === "add" ? { add: videoIds } : { remove: videoIds },
			});
			ctx.result(res, () => printCollection(res.collection));
			return;
		}
		case "videos": {
			const [id, ...extra] = rest;
			if (!id) usage("collection", "kinema collection videos <collectionId>");
			noExtra(extra, "collection");
			const res = await ctx.paged("collection", (page) =>
				api.call<ListResponse<Video>>("GET", `/api/collections/${enc(id)}/videos`, { query: page }),
			);
			ctx.result(res, () => {
				if (res.data.length === 0) out("no videos");
				const rows = res.data.map((v) => [
					v.id,
					v.kind,
					v.status,
					v.durationSeconds === null ? "" : formatCompactDuration(v.durationSeconds),
					v.title,
				]);
				for (const line of formatTable(rows)) out(line);
				moreHint(res.nextCursor);
			});
			return;
		}
		default:
			usage("collection", "kinema collection ls|new|add|rm|videos ...");
	}
}
