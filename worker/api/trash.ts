// Move active rows out of all query paths in one D1 transaction. Snapshot
// one row at a time inside SQLite, so a folder never needs to fit in a blob.
import { getTableColumns, getTableName, type SQL, sql, type Table } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { Hono } from "hono";
import type { TrashItem } from "#shared/operations/library.ts";
import { currentTeam } from "../bootstrap.ts";
import { commentAttachments } from "../db/schema/attachments.ts";
import { comments, projects, transcriptSegments, videoFiles, videoLinks, videos } from "../db/schema.ts";
import { type AppEnv, apiError, newId } from "../http.ts";
import { signalTeam } from "../rooms/signal.ts";
import { abortMultipart, deleteObject, deleteObjectS3 } from "../storage/r2.ts";
import { videoProvider } from "../video/select.ts";
import { afterResponse, requireWrite } from "./access.ts";
import { deleteTranscriptCache } from "./agent-media.ts";
import { folderSubtreeSql, subtreeVideoIdsSql } from "./folder-scope.ts";

export const trashRoutes = new Hono<AppEnv>();
const retentionMs = 30 * 86400000;
const dialect = new SQLiteSyncDialect();
function statement(env: Env, query: SQL) {
	const { sql: text, params } = dialect.sqlToQuery(query);
	return env.DB.prepare(text).bind(...params);
}

function snapshot(table: Table) {
	return {
		name: getTableName(table),
		columns: Object.values(getTableColumns(table)).map((column) => column.name),
	};
}
const archive = [
	snapshot(projects),
	snapshot(videos),
	snapshot(videoFiles),
	snapshot(comments),
	snapshot(commentAttachments),
	snapshot(transcriptSegments),
	{ name: "transcript_edits", columns: ["video_id", "revision", "language", "cues"] },
	snapshot(videoLinks),
];

type Deletion = {
	teamId: string;
	rootId: string;
	kind: TrashItem["kind"];
	name: string;
	userId: string;
	stackId?: string;
};

export async function moveToTrash(env: Env, item: Deletion) {
	const { rootId, kind, stackId } = item;
	const batch = newId();
	const now = Date.now();
	const queries: SQL[] = [
		sql`insert into trash_items (id,team_id,root_id,kind,name,deleted_by,deleted_at,expires_at)
 values (${batch},${item.teamId},${rootId},${kind},${item.name},${item.userId},${now},${now + retentionMs})`,
	];
	const ids =
		kind === "folder"
			? subtreeVideoIdsSql(rootId)
			: kind === "stack"
				? sql`select id from videos where version_stack_id=${stackId}`
				: sql`select id from videos where id=${rootId}`;
	// Children first on delete. The subtree and stack are re-read within the batch.
	for (const { name, columns } of [...archive].reverse()) {
		if (name === "projects" && kind !== "folder") continue;
		let where = sql`video_id in (${ids})`;
		if (name === "projects") where = sql`id in (${folderSubtreeSql(rootId)})`;
		if (name === "videos") where = sql`id in (${ids})`;
		if (name === "video_links") where = sql`cut_id in (${ids}) or raw_id in (${ids})`;
		const fields = columns.map((column) => sql`${sql.raw(`'${column}'`)},${sql.identifier(column)}`);
		const table = sql.identifier(name);
		queries.push(
			sql`insert into trash_rows(batch,entity,payload)
    select ${batch},${name},json_object(${sql.join(fields, sql`, `)}) from ${table} where ${where}`,
			sql`delete from ${table} where ${where}`,
		);
	}
	if (stackId && kind !== "stack") {
		queries.push(recomputeHeads(sql`select ${stackId}`));
	}
	await env.DB.batch(queries.map((query) => statement(env, query)));
}

function recomputeHeads(stacks: SQL) {
	return sql`with heads as materialized (
 select id,version_stack_id,row_number() over (partition by version_stack_id order by version_number desc,picked desc,created_at desc,rowid desc) as rank
 from videos where version_stack_id in (${stacks}))
 update videos set superseded_by_id=nullif((select h.id from heads h where h.rank=1 and h.version_stack_id=videos.version_stack_id),id)
 where version_stack_id in (${stacks})`;
}

trashRoutes.get("/trash", async (c) => {
	requireWrite(c.var.user);
	const team = await currentTeam(c.var.db);
	const result =
		await c.env.DB.prepare(`select t.id,t.root_id as rootId,t.name,t.kind,t.deleted_at as deletedAt,t.expires_at as expiresAt,
 coalesce(u.name,'Former member') as deletedBy,
 (select count(*) from trash_rows where batch=t.id and entity='videos') as videos,
 (select count(*) from trash_rows where batch=t.id and entity='projects') as folders
 from trash_items t left join users u on u.id=t.deleted_by where t.team_id=? and t.purging=0 and t.expires_at>? order by t.deleted_at desc`)
			.bind(team.id, Date.now())
			.all<TrashItem>();
	return c.json({ data: result.results });
});

trashRoutes.post("/trash/:trashId/restore", async (c) => {
	requireWrite(c.var.user);
	const team = await currentTeam(c.var.db);
	const id = c.req.param("trashId");
	const now = Date.now();
	const active = sql`select id from trash_items where id=${id} and team_id=${team.id} and purging=0 and expires_at>${now}`;
	const rows = sql`select payload from trash_rows where batch in (${active}) and entity='videos'`;
	const stacks = sql`select distinct json_extract(payload,'$.version_stack_id') from (${rows})`;
	const recovered = newId();
	const queries: SQL[] = [];
	for (const { name, columns } of archive) {
		const fields = columns.map((column) => sql.identifier(column));
		const values = columns.map((column) => sql`json_extract(payload,${sql.raw(`'$.${column}'`)})`);
		if (name === "projects") {
			const parent = values[columns.indexOf("parent_id")];
			values[columns.indexOf("parent_id")] =
				sql`case when ${parent} in (select id from projects union all select json_extract(payload,'$.id') from trash_rows where batch=${id} and entity='projects') then ${parent} end`;
		}
		if (name === "videos") {
			// If a parent was deleted separately, preserve the video in a real folder.
			queries.push(sql`insert into projects(id,team_id,name,created_at,updated_at)
 select ${recovered},${team.id},'Recovered',${now},${now}
 where exists(select 1 from (${rows}) where json_extract(payload,'$.project_id') not in (select id from projects)
 and json_extract(payload,'$.version_stack_id') not in (select version_stack_id from videos))`);
			values[columns.indexOf("project_id")] = sql`coalesce(
 (select project_id from videos where version_stack_id=json_extract(payload,'$.version_stack_id') limit 1),
 (select id from projects where id=json_extract(payload,'$.project_id')),${recovered})`;
			// An editor may already have used the old slot or picked a new look.
			values[columns.indexOf("version_number")] =
				sql`case when exists(select 1 from videos where version_stack_id=json_extract(payload,'$.version_stack_id') and version_number=json_extract(payload,'$.version_number') and coalesce(variant,'')=coalesce(json_extract(payload,'$.variant'),''))
 then (select max(version_number)+1 from videos where version_stack_id=json_extract(payload,'$.version_stack_id')) else json_extract(payload,'$.version_number') end`;
			values[columns.indexOf("picked")] =
				sql`json_extract(payload,'$.picked') and not exists(select 1 from videos where version_stack_id=json_extract(payload,'$.version_stack_id') and version_number=json_extract(payload,'$.version_number') and picked=1)`;
		}
		queries.push(sql`insert into ${sql.identifier(name)} (${sql.join(fields, sql`, `)})
 select ${sql.join(values, sql`, `)} from trash_rows where batch in (${active}) and entity=${name} order by rowid`);
	}
	queries.push(
		recomputeHeads(stacks),
		sql`delete from trash_rows where batch in (${active})`,
		sql`delete from trash_items where id in (${active}) returning root_id`,
	);
	const results = await c.env.DB.batch<{ root_id: string }>(queries.map((query) => statement(c.env, query)));
	const root = results.at(-1)?.results[0]?.root_id;
	if (!root) apiError(404, "not_found", "Deletion expired or already restored.");
	afterResponse(c, signalTeam(c.env, team.id, { type: "folder.changed", folderId: null }));
	return c.json({ restored: root });
});

// Expired groups are no longer restorable. Retain each storage reference
// until cleanup succeeds, so the next scheduled run can retry it safely.
export async function purgeExpiredTrash(env: Env, now = Date.now()) {
	const db = env.DB;
	const expired = await db
		.prepare(
			"update trash_items set purging=1 where id in (select id from trash_items where expires_at<=? order by expires_at limit 10) returning id",
		)
		.bind(now)
		.all<{ id: string }>();
	for (const { id } of expired.results) {
		const rows = await db
			.prepare(
				"select rowid as seq,entity,payload from trash_rows where batch=? and entity in ('videos','video_files','comment_attachments') limit 20",
			)
			.bind(id)
			.all<{ seq: number; entity: string; payload: string }>();
		for (const row of rows.results) {
			const data = JSON.parse(row.payload);
			try {
				if (row.entity === "videos") {
					for (const asset of [data.mux_asset_id, data.pending_mux_asset_id])
						if (asset) await videoProvider(env).deleteAsset(asset);
					await deleteTranscriptCache(env, data.id);
				} else if (data.key) {
					if (data.status === "uploading" && data.upload_id)
						await abortMultipart(env, data.key, data.upload_id);
					if (row.entity === "comment_attachments") await deleteObjectS3(env, data.key);
					else await deleteObject(env, data.key);
				}
				await db.prepare("delete from trash_rows where batch=? and rowid=?").bind(id, row.seq).run();
			} catch (error) {
				console.error("Expired media cleanup failed", id, row.seq, error);
			}
		}
		const done =
			"not exists(select 1 from trash_rows where batch=? and entity in ('videos','video_files','comment_attachments'))";
		await db.batch([
			db.prepare(`delete from trash_items where id=? and ${done}`).bind(id, id),
			db
				.prepare("delete from trash_rows where batch=? and not exists(select 1 from trash_items where id=?)")
				.bind(id, id),
		]);
	}
}
