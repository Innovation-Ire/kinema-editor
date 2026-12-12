// Folder scope for every route: the folders under a folder, the folders
// above it, and what a folder-limited key may see, as SQL subqueries for
// `x in (...)` filters (evaluated inside each statement, so they see rows
// committed after any earlier read) and, for a team's folders already in
// memory, as sets. Only displayed breadcrumbs have a depth limit. Subtree
// membership, key scope and move guards must see the whole tree.

import { type SQL, sql } from "drizzle-orm";
import type { Viewer } from "./key-scope.ts";

/** Maximum number of ancestors to display in a breadcrumb path. */
export const MAX_BREADCRUMB_DEPTH = 64;

const DEPTH_CAP = sql.raw(String(MAX_BREADCRUMB_DEPTH));

/** UNION on id alone visits each folder once, even in a cycle or with overlapping roots. */
function subtreeFrom(seed: SQL): SQL {
	return sql`with recursive sub(id) as (
		${seed}
		union
		select p.id from projects p join sub on p.parent_id = sub.id
	) select id from sub`;
}

/** The folder and all its ancestors for membership checks, including the atomic move guard. */
export function folderAncestorIdsSql(folderId: string): SQL {
	return sql`with recursive ancestors(id, parent_id) as (
		select id, parent_id from projects where id = ${folderId}
		union
		select p.id, p.parent_id from projects p join ancestors a on p.id = a.parent_id
	) select id from ancestors`;
}

/** Subquery: the folder and every folder under it. No rows when the folder doesn't exist. */
export function folderSubtreeSql(rootId: string): SQL {
	return subtreeFrom(sql`select id from projects where id = ${rootId}`);
}

/** folderSubtreeSql seeded with the id itself, so a since-deleted folder still matches (its events). */
export function folderIdSubtreeSql(rootId: string): SQL {
	return subtreeFrom(sql`select ${rootId}`);
}

/** Subquery: every video in the subtree of `rootId`. */
export function subtreeVideoIdsSql(rootId: string): SQL {
	return sql`select v.id from videos v where v.project_id in (${folderSubtreeSql(rootId)})`;
}

/**
 * Subquery: a folder and its ancestors, nearest first, as (id, name, depth)
 * with depth 0 for the folder. `folderId` may be a scalar subquery. Stops
 * MAX_BREADCRUMB_DEPTH levels up; a cycle repeats ids, which callers cut.
 */
export function folderChainSql(folderId: string | SQL): SQL {
	return sql`with recursive chain(id, name, parent_id, depth) as (
		select id, name, parent_id, 0 from projects where id = ${folderId}
		union
		select p.id, p.name, p.parent_id, chain.depth + 1 from projects p join chain on p.id = chain.parent_id
		where chain.depth < ${DEPTH_CAP}
	) select id, name, depth from chain order by depth`;
}

/**
 * Subquery selecting every folder id a folder-limited principal may see (its
 * folders and their subtrees). null when it has no folder rule.
 */
export function visibleFoldersSql(principal: Viewer): SQL | null {
	const folderIds = principal.constraints?.folderIds;
	if (!folderIds) return null;
	return subtreeFrom(
		sql`select id from projects where id in (select value from json_each(${JSON.stringify(folderIds)}))`,
	);
}

// ---------------------------------------------------------------------------
// In memory, from a team's folders already loaded

type FolderNode = { id: string; parentId: string | null };

/** Folder ids under `rootIds` (the roots included), from the team's folders. Roots not in `byId` are skipped. */
export function subtreeIn(byId: ReadonlyMap<string, FolderNode>, rootIds: readonly string[]): Set<string> {
	const childrenOf = new Map<string, string[]>();
	for (const folder of byId.values()) {
		if (!folder.parentId) continue;
		const list = childrenOf.get(folder.parentId) ?? [];
		list.push(folder.id);
		childrenOf.set(folder.parentId, list);
	}
	const out = new Set(rootIds.filter((id) => byId.has(id)));
	// Set iteration also visits children added during the walk.
	for (const id of out) {
		for (const child of childrenOf.get(id) ?? []) out.add(child);
	}
	return out;
}

/** The folders a folder-limited principal may see, like visibleFoldersSql, without a query. null when unlimited. */
export function visibleFoldersIn(
	byId: ReadonlyMap<string, FolderNode>,
	principal: Viewer,
): Set<string> | null {
	const folderIds = principal.constraints?.folderIds;
	return folderIds ? subtreeIn(byId, folderIds) : null;
}

// ---------------------------------------------------------------------------
// Text filters

/** `%term%` for LIKE ... ESCAPE '\', with the caller's wildcards taken literally. */
export function likePattern(q: string): string {
	return `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}
