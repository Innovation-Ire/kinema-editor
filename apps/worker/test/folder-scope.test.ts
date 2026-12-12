// apps/worker/api/folder-scope.ts: subtrees, ancestor chains and key visibility,
// in SQL and in memory, agreeing with each other, safe on a cycle with
// a depth limit only on breadcrumbs.
import { env } from "cloudflare:test";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
	folderChainSql,
	folderIdSubtreeSql,
	folderSubtreeSql,
	likePattern,
	MAX_BREADCRUMB_DEPTH,
	subtreeIn,
	visibleFoldersIn,
	visibleFoldersSql,
} from "../api/folder-scope.ts";
import type { Viewer } from "../api/key-scope.ts";
import { getDb } from "../db/client.ts";
import { projects } from "../db/schema.ts";
import { resetTables } from "./api-helpers.ts";

type Row = { id: string; parentId: string | null };

// root > a > (a1, a2 > a2x), root > b; c <-> d is a cycle; deep is a chain past the cap.
const TREE: Row[] = [
	{ id: "root", parentId: null },
	{ id: "a", parentId: "root" },
	{ id: "a1", parentId: "a" },
	{ id: "a2", parentId: "a" },
	{ id: "a2x", parentId: "a2" },
	{ id: "b", parentId: "root" },
	{ id: "c", parentId: "d" },
	{ id: "d", parentId: "c" },
	{ id: "orphan", parentId: "gone" },
];
const DEEP: Row[] = Array.from({ length: MAX_BREADCRUMB_DEPTH + 3 }, (_, i) => ({
	id: `deep${i}`,
	parentId: i === 0 ? null : `deep${i - 1}`,
}));
const ALL = [...TREE, ...DEEP];
const byId = new Map(ALL.map((row) => [row.id, row]));

const viewer = (folderIds: string[] | null): Viewer => ({
	constraints:
		folderIds === null ? null : { folderIds, videoKinds: null, allowedIps: null, rateLimitPerMinute: null },
	effectiveScopes: new Set(),
});

async function ids(query: SQL): Promise<string[]> {
	const rows = await getDb(env).all<{ id: string }>(query);
	return rows.map((row) => row.id).sort();
}

beforeEach(async () => {
	await resetTables();
	const db = getDb(env);
	const now = Date.now();
	const rows = ALL.map((row) => ({ ...row, teamId: "team", name: row.id, createdAt: now, updatedAt: now }));
	// D1 caps bound parameters per statement, so insert a few rows at a time.
	for (let i = 0; i < rows.length; i += 10) await db.insert(projects).values(rows.slice(i, i + 10));
});

describe("subtrees", () => {
	const cases: [root: string, expected: string[]][] = [
		["root", ["a", "a1", "a2", "a2x", "b", "root"]],
		["a2", ["a2", "a2x"]],
		["b", ["b"]],
		["c", ["c", "d"]],
		["missing", []],
	];
	it.each(cases)("%s", async (root, expected) => {
		expect(await ids(folderSubtreeSql(root))).toEqual(expected);
		expect([...subtreeIn(byId, [root])].sort()).toEqual(expected);
	});

	it("can count a folder that is gone (its events), with whatever still hangs off it", async () => {
		expect(await ids(folderIdSubtreeSql("gone"))).toEqual(["gone", "orphan"]);
	});

	it("includes every descendant in SQL and in memory", async () => {
		const expected = DEEP.map((row) => row.id).sort();
		expect(await ids(folderSubtreeSql("deep0"))).toEqual(expected);
		expect([...subtreeIn(byId, ["deep0"])].sort()).toEqual(expected);
	});
});

describe("ancestor chains", () => {
	it("lists a folder and its ancestors, nearest first", async () => {
		const rows = await getDb(env).all<{ id: string; depth: number }>(folderChainSql("a2x"));
		expect(rows.map((row) => [row.id, row.depth])).toEqual([
			["a2x", 0],
			["a2", 1],
			["a", 2],
			["root", 3],
		]);
	});

	it("ends on a cycle and at the cap", async () => {
		const cycle = await getDb(env).all<{ id: string }>(folderChainSql("c"));
		expect(cycle.length).toBe(MAX_BREADCRUMB_DEPTH + 1);
		const deep = await getDb(env).all<{ id: string }>(folderChainSql(`deep${MAX_BREADCRUMB_DEPTH + 2}`));
		expect(deep.length).toBe(MAX_BREADCRUMB_DEPTH + 1);
	});
});

describe("key visibility", () => {
	it("is null without a folder rule", () => {
		expect(visibleFoldersSql(viewer(null))).toBeNull();
		expect(visibleFoldersIn(byId, viewer(null))).toBeNull();
	});

	it("is the key's folders and below, the same in SQL and in memory", async () => {
		const principal = viewer(["a", "b", "missing"]);
		const expected = ["a", "a1", "a2", "a2x", "b"];
		expect(await ids(visibleFoldersSql(principal) as SQL)).toEqual(expected);
		expect([...(visibleFoldersIn(byId, principal) ?? [])].sort()).toEqual(expected);
	});
});

it("escapes LIKE wildcards", () => {
	expect(likePattern("50%_off\\")).toBe("%50\\%\\_off\\\\%");
});
