import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { requireWrite } from "../../../worker/api/access.ts";
import { currentTeam } from "../../../worker/bootstrap.ts";
import { emitEvent } from "../../../worker/events/emit.ts";
import type { AppEnv } from "../../../worker/http.ts";
import type { Row } from "../db/pool.ts";
import { HostError } from "../db/repository.ts";
import type { LegacyDatabase } from "./database.ts";
export const legacyConnection = (env: Env) => (env.DB as unknown as LegacyDatabase).connection;
const tables = [
	"projects",
	"videos",
	"video_files",
	"comments",
	"comment_attachments",
	"transcript_segments",
	"transcript_edits",
	"video_links",
] as const;
type Snapshot = Record<(typeof tables)[number], Row[]> & { members: Row[] };
export const legacyTrashRoutes = new Hono<AppEnv>();
legacyTrashRoutes.get("/trash", async (c) => {
	requireWrite(c.var.user);
	const db = legacyConnection(c.env);
	const rows = (
		await db.query(
			`SELECT t.*,u.name AS author FROM host_legacy_trash t JOIN users u ON u.id=t.deleted_by WHERE expires_at>$1 ORDER BY deleted_at DESC,id`,
			[Date.now()],
		)
	).rows;
	return c.json({
		data: rows.map((r) => ({
			id: r.id,
			rootId: r.root_id,
			name: r.name,
			kind: r.kind,
			deletedAt: Number(r.deleted_at),
			expiresAt: Number(r.expires_at),
			deletedBy: r.author,
			videos: (r.snapshot as Snapshot).videos.length,
			folders: (r.snapshot as Snapshot).projects.length,
		})),
	});
});
for (const resource of ["videos", "folders"] as const)
	legacyTrashRoutes.delete(`/${resource}/:id`, async (c) => {
		requireWrite(c.var.user);
		const db = legacyConnection(c.env),
			id = c.req.param("id");
		const root = (
			await db.query(`SELECT * FROM ${resource === "videos" ? "videos" : "projects"} WHERE id=$1`, [id])
		).rows[0];
		if (!root) throw new HostError("not_found", "Item not found", 404);
		const stack = c.req.query("stack") === "true" || c.req.query("stack") === "1";
		const dryRun = c.req.query("dryRun") === "true" || c.req.query("dryRun") === "1";
		const folders =
			resource === "folders"
				? (
						await db.query(
							"WITH RECURSIVE tree AS (SELECT * FROM projects WHERE id=$1 UNION ALL SELECT p.* FROM projects p JOIN tree ON p.parent_id=tree.id) SELECT * FROM tree",
							[id],
						)
					).rows
				: [];
		const folderIds = folders.map((r) => r.id);
		const videos = (
			await db.query(
				resource === "folders"
					? "SELECT * FROM videos WHERE project_id=ANY($1::text[])"
					: stack
						? "SELECT * FROM videos WHERE version_stack_id=$1"
						: "SELECT * FROM videos WHERE id=$1",
				[resource === "folders" ? folderIds : stack ? root.version_stack_id : id],
			)
		).rows;
		const videoIds = videos.map((r) => r.id);
		const snapshot = {
			projects: folders,
			videos,
			members: (
				await db.query("SELECT * FROM host_project_members WHERE project_id=ANY($1::text[])", [folderIds])
			).rows,
		} as Snapshot;
		for (const table of tables.slice(2))
			snapshot[table] = (
				await db.query(
					`SELECT * FROM ${table} WHERE ${table === "video_links" ? "cut_id=ANY($1::text[]) OR raw_id=ANY($1::text[])" : "video_id=ANY($1::text[])"}`,
					[videoIds],
				)
			).rows;
		const result = {
			id,
			dryRun,
			deleted: !dryRun,
			removes: {
				folders: folders.length,
				videos: videos.length,
				comments: snapshot.comments.length,
				files: snapshot.video_files.filter((f) => f.key).length,
				bytes: snapshot.video_files.reduce((n, f) => n + Number(f.size_bytes ?? 0), 0),
			},
			folderIds,
			videoIds,
			commentIds: snapshot.comments.map((r) => r.id),
		};
		if (dryRun) return c.json(result);
		const stacks = [...new Set(videos.map((v) => String(v.version_stack_id)))].sort();
		for (const stackId of stacks)
			await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,1))", [stackId]);
		// Host revisions and imported originals retain hard references; never break a saved edit to empty trash.
		const pinned = (
			await db.query(
				`SELECT 1 FROM host_media WHERE video_id=ANY($1::text[]) UNION ALL SELECT 1 FROM host_publications WHERE video_id=ANY($1::text[]) UNION ALL SELECT 1 FROM host_sequences WHERE project_id=ANY($2::text[]) LIMIT 1`,
				[videoIds, folderIds],
			)
		).rows;
		if (pinned.length)
			throw new HostError(
				"referenced_media",
				"This item is retained by an editor sequence or host media",
				409,
			);
		const now = Date.now();
		await db.query(
			"INSERT INTO host_legacy_trash(id,root_id,kind,name,deleted_by,deleted_at,expires_at,snapshot) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
			[
				randomUUID(),
				id,
				resource === "folders" ? "folder" : stack ? "stack" : "video",
				root.title ?? root.name,
				c.var.user.id,
				now,
				now + 30 * 86400000,
				JSON.stringify(snapshot),
			],
		);
		for (const table of [...tables].reverse()) {
			if (table === "projects") {
				if (folderIds.length) {
					await db.query("DELETE FROM host_project_members WHERE project_id=ANY($1::text[])", [folderIds]);
					await db.query("DELETE FROM projects WHERE id=ANY($1::text[])", [folderIds]);
				}
			} else
				await db.query(
					`DELETE FROM ${table} WHERE ${table === "videos" ? "id" : table === "video_links" ? "cut_id" : "video_id"}=ANY($1::text[])${table === "video_links" ? " OR raw_id=ANY($1::text[])" : ""}`,
					[videoIds],
				);
		}
		await heads(db, stacks);
		const team = await currentTeam(c.var.db);
		emitEvent(c, {
			type: resource === "folders" ? "folder.deleted" : "video.deleted",
			teamId: team.id,
			folderId: resource === "folders" ? String(root.parent_id ?? "") || null : String(root.project_id),
			videoId: resource === "videos" ? id : undefined,
			data: { previous: root, videoIds, commentIds: result.commentIds },
		});
		return c.json(result);
	});
async function heads(db: ReturnType<typeof legacyConnection>, stacks: string[]) {
	await db.query(
		`WITH heads AS (SELECT DISTINCT ON(version_stack_id) id,version_stack_id FROM videos WHERE version_stack_id=ANY($1::text[]) ORDER BY version_stack_id,version_number DESC,picked DESC,created_at DESC,id DESC) UPDATE videos v SET superseded_by_id=NULLIF(h.id,v.id) FROM heads h WHERE v.version_stack_id=h.version_stack_id`,
		[stacks],
	);
}
legacyTrashRoutes.post("/trash/:id/restore", async (c) => {
	requireWrite(c.var.user);
	const db = legacyConnection(c.env);
	const item = (
		await db.query("SELECT * FROM host_legacy_trash WHERE id=$1 AND expires_at>$2 FOR UPDATE", [
			c.req.param("id"),
			Date.now(),
		])
	).rows[0];
	if (!item) throw new HostError("not_found", "Deletion expired or already restored", 404);
	const snapshot = item.snapshot as Snapshot;
	const team = await currentTeam(c.var.db);
	const stacks = [...new Set(snapshot.videos.map((v) => String(v.version_stack_id)))].sort();
	for (const stack of stacks) await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,1))", [stack]);
	for (const folder of snapshot.projects) {
		if (
			folder.parent_id &&
			!snapshot.projects.some((p) => p.id === folder.parent_id) &&
			!(await db.query("SELECT id FROM projects WHERE id=$1", [folder.parent_id])).rows.length
		)
			folder.parent_id = null;
	}
	let recovered: string | undefined;
	const renumber = new Map<string, number>();
	for (const video of snapshot.videos) {
		const existing = (
			await db.query("SELECT * FROM videos WHERE version_stack_id=$1 ORDER BY version_number DESC", [
				video.version_stack_id,
			])
		).rows;
		if (existing[0]) video.project_id = existing[0].project_id;
		else if (
			!snapshot.projects.some((p) => p.id === video.project_id) &&
			!(await db.query("SELECT id FROM projects WHERE id=$1", [video.project_id])).rows.length
		) {
			if (!recovered) {
				recovered = randomUUID();
				await db.query(
					"INSERT INTO projects(id,team_id,name,created_at,updated_at) VALUES($1,$2,'Recovered',$3,$3)",
					[recovered, team.id, Date.now()],
				);
			}
			video.project_id = recovered;
		}
		const key = `${video.version_stack_id}:${video.version_number}`;
		if (
			!renumber.has(key) &&
			existing.some(
				(v) =>
					Number(v.version_number) === Number(video.version_number) &&
					String(v.variant ?? "") === String(video.variant ?? ""),
			)
		)
			renumber.set(
				key,
				Math.max(
					...existing.map((v) => Number(v.version_number)),
					...snapshot.videos
						.filter((v) => v.version_stack_id === video.version_stack_id)
						.map((v) => Number(v.version_number)),
					...renumber.values(),
				) + 1,
			);
		if (renumber.has(key)) video.version_number = renumber.get(key);
		if (existing.some((v) => Number(v.version_number) === Number(video.version_number) && v.picked))
			video.picked = false;
	}
	for (const table of tables)
		for (const row of snapshot[table])
			await db.query(`INSERT INTO ${table} SELECT * FROM jsonb_populate_record(NULL::${table},$1::jsonb)`, [
				JSON.stringify(row),
			]);
	for (const member of snapshot.members ?? [])
		await db.query(
			"INSERT INTO host_project_members SELECT * FROM jsonb_populate_record(NULL::host_project_members,$1::jsonb)",
			[JSON.stringify(member)],
		);
	await heads(db, stacks);
	await db.query("DELETE FROM host_legacy_trash WHERE id=$1", [item.id]);
	emitEvent(c, { type: "folder.updated", teamId: team.id, data: { restored: item.root_id } });
	return c.json({ restored: item.root_id });
});
