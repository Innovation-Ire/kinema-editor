import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { currentTeam, defaultTeam, ensureDefaultTeam } from "../../../worker/bootstrap.ts";
import { getDb } from "../../../worker/db/client.ts";
import { migrate } from "../db/migrate.ts";
import { createPool, type Pool, type Queryable, type Row } from "../db/pool.ts";
import { HostRepository } from "../db/repository.ts";
import { SessionService } from "../security/sessions.ts";
import { LegacyDatabase } from "./database.ts";
import { maintainLegacyStores } from "./maintenance.ts";
import { PostgresObjectStore } from "./objects.ts";
import { createLegacyService, mapAgentComments } from "./service.ts";
import { postgresSql } from "./sql.ts";
import { PostgresWatcherIndex } from "./watcher.ts";

test("SQL compatibility preserves literals and fails closed", () => {
	assert.equal(postgresSql("select '?' as text, ? as value", 1), "select '?' as text , $1 as value");
	assert.throws(() => postgresSql("select 1; delete from users", 0));
	assert.throws(() => postgresSql("pragma foreign_keys=off", 0));
	assert.throws(() => postgresSql("select ?", 0));
	assert.throws(() => postgresSql("select json_extract(data,?) from events", 1));
	assert.match(postgresSql("select id from videos where picked=0 limit 100", 0), /picked = false limit 100/);
});
const url = process.env.HOST_TEST_DATABASE_URL;
test("existing review handlers on PostgreSQL: drawings, replies, queries, versions and device sessions", {
	skip: !url,
}, async () => {
	const admin = createPool(url!);
	const directory = await mkdtemp(join(tmpdir(), "legacy-pg-"));
	const schema = `legacy_${randomUUID().replaceAll("-", "")}`;
	let pool: Pool | undefined;
	try {
		await admin.query(`CREATE SCHEMA ${schema}`);
		const scoped = new URL(url!);
		scoped.searchParams.set("options", `-c search_path=${schema}`);
		pool = createPool(scoped.toString());
		await migrate(pool);
		const compatibility = new LegacyDatabase(pool);
		const configured = getDb({
			DB: compatibility,
			DEFAULT_TEAM_NAME: "  Custom host  ",
			DEFAULT_TEAM_SLUG: " custom-host ",
		} as unknown as Env);
		assert.deepEqual(defaultTeam({}), { name: "Kinema", slug: "kinema" });
		await ensureDefaultTeam(configured);
		assert.equal((await currentTeam(configured)).name, "Custom host");
		await ensureDefaultTeam(
			getDb({
				DB: compatibility,
				DEFAULT_TEAM_NAME: "Do not rename",
				DEFAULT_TEAM_SLUG: "other",
			} as unknown as Env),
		);
		assert.equal((await pool.query("SELECT name FROM teams")).rows[0]!.name, "Custom host");
		await pool.query("DELETE FROM teams");

		await assert.rejects(
			compatibility.batch([
				compatibility
					.prepare("INSERT INTO teams(id,name,slug,created_at) VALUES(?,?,?,?)")
					.bind("rollback", "Rollback", "rollback", 0),
				compatibility
					.prepare("INSERT INTO teams(id,name,slug,created_at) VALUES(?,?,?,?)")
					.bind("rollback", "Duplicate", "duplicate", 0),
			]),
		);
		assert.equal((await pool.query("SELECT id FROM teams WHERE id='rollback'")).rows.length, 0);
		const sessions = new SessionService(pool, {
			origin: "https://kinema.example",
			setupToken: "s".repeat(32),
		});
		await sessions.bootstrap(
			{
				setupToken: "s".repeat(32),
				email: "owner@example.com",
				name: "Owner",
				password: "correct horse battery staple",
			},
			"test",
		);
		const first = await sessions.login("owner@example.com", "correct horse battery staple", "Mac", "test");
		const second = await sessions.login(
			"owner@example.com",
			"correct horse battery staple",
			"Browser",
			"test",
		);
		const objects = new PostgresObjectStore(pool, directory);
		await objects.initialize();
		let app = createLegacyService({
			pool,
			sessions,
			objects,
			media: { playback: async () => new Response(), download: async () => new Response() },
		});
		async function request(path: string, method = "GET", body?: unknown, grant = first) {
			const response = await app.request(`https://kinema.example/api${path}`, {
				method,
				headers: {
					cookie: grant.cookie.split(";")[0]!,
					origin: sessions.origin,
					"x-csrf-token": grant.csrfToken,
					"content-type": "application/json",
				},
				body: body === undefined ? undefined : JSON.stringify(body),
			});
			const result = (await response.json()) as any;
			assert.ok(response.status < 400, `${method} ${path}: ${response.status} ${JSON.stringify(result)}`);
			return result;
		}
		assert.equal(
			(
				await app.request("https://kinema.example/api/whoami", {
					headers: {
						"cf-access-authenticated-user-email": "owner@example.com",
						authorization: "Bearer fake",
					},
				})
			).status,
			401,
		);
		assert.equal((await request("/whoami")).via, "session");
		await request("/team");
		await request("/team/members");
		await request("/folders");
		const folder = (await pool.query("SELECT id FROM projects LIMIT 1")).rows[0]!;
		await request(`/folders/${folder.id}/tree`);
		await request("/selects");
		await request("/stringouts");
		await request("/metadata-fields");
		const video = (
			await request("/videos", "POST", { folderId: folder.id, kind: "cut", title: "Review cut" })
		).video;
		const destination = (await request("/folders", "POST", { name: "Move destination" })).folder;
		const ordinary = (
			await request("/videos", "POST", { folderId: folder.id, kind: "cut", title: "Movable" })
		).video;
		await request(`/videos/${ordinary.id}`, "PATCH", { folderId: destination.id });
		await request("/videos/bulk-update", "POST", { ids: [ordinary.id], patch: { folderId: folder.id } });
		const original = (
			await request("/videos", "POST", { folderId: folder.id, kind: "raw", title: "Host original" })
		).video;
		await pool.query(
			"INSERT INTO host_media(id,project_id,video_id,kind,original_name,local_path,sha256,size_bytes,status,metadata) VALUES('guard-media',$1,$2,'original','original.mp4','/fixture/original',repeat('a',64),12,'ready','{}')",
			[folder.id, original.id],
		);
		const cut = (
			await request("/videos", "POST", { folderId: folder.id, kind: "cut", title: "Published cut" })
		).video;
		const sibling = (await request(`/videos/${cut.id}/versions`, "POST", {})).video;
		await pool.query(
			"INSERT INTO host_sequences(id,project_id,name,width,height,rate_num,rate_den,start_timecode,audio_sample_rate,stack_id) VALUES('guard-seq',$1,'Sequence',320,180,24,1,'00:00:00:00',48000,$2)",
			[
				folder.id,
				(await pool.query("SELECT version_stack_id FROM videos WHERE id=$1", [cut.id])).rows[0]!
					.version_stack_id,
			],
		);
		await pool.query(
			"INSERT INTO host_requests(id,project_id,sequence_id,requester_id,action,idempotency_key,input_hash,instructions) VALUES('guard-request',$1,'guard-seq',$2,'edit','guard','hash','fixture')",
			[folder.id, first.session.userId],
		);
		await pool.query(
			"INSERT INTO host_revisions(id,sequence_id,author_id,request_id,snapshot,operations) VALUES('guard-revision','guard-seq',$1,'guard-request','{}','[]')",
			[first.session.userId],
		);
		await pool.query("UPDATE host_sequences SET head_revision_id='guard-revision' WHERE id='guard-seq'");
		await pool.query(
			"INSERT INTO host_jobs(id,request_id,sequence_id,kind,revision_id) VALUES('guard-job','guard-request','guard-seq','edit','guard-revision')",
		);
		await pool.query(
			`INSERT INTO host_artifacts(id,job_id,revision_id,profile,local_path,sha256,size_bytes,validation) VALUES('guard-artifact','guard-job','guard-revision','{}','/fixture/render',repeat('b',64),12,'{"valid":true}')`,
		);
		await pool.query(
			"INSERT INTO host_publications(revision_id,request_id,video_id,artifact_id) VALUES('guard-revision','guard-request',$1,'guard-artifact')",
			[cut.id],
		);
		const before = (
			await pool.query("SELECT id,project_id,version_number,superseded_by_id FROM videos ORDER BY id")
		).rows;
		async function conflict(path: string, method: string, body: unknown) {
			const response = await app.request(`https://kinema.example/api${path}`, {
				method,
				headers: {
					cookie: first.cookie.split(";")[0]!,
					origin: sessions.origin,
					"x-csrf-token": first.csrfToken,
					"content-type": "application/json",
				},
				body: JSON.stringify(body),
			});
			assert.equal(response.status, 409);
			const result = (await response.json()) as any;
			assert.equal(result.error.code, "host_identity_conflict");
			return result;
		}
		for (const id of [original.id, cut.id, sibling.id]) {
			await conflict(`/videos/${id}`, "PATCH", { folderId: destination.id });
			await conflict("/videos/bulk-update", "POST", {
				ids: [ordinary.id, id],
				patch: { folderId: destination.id },
			});
		}
		assert.match(
			(await conflict(`/videos/${sibling.id}/versions`, "PATCH", { order: [sibling.id, cut.id] })).error
				.message,
			/Restore/,
		);
		assert.deepEqual(
			(await pool.query("SELECT id,project_id,version_number,superseded_by_id FROM videos ORDER BY id")).rows,
			before,
		);
		assert.equal(
			(await pool.query("SELECT head_revision_id FROM host_sequences WHERE id='guard-seq'")).rows[0]!
				.head_revision_id,
			"guard-revision",
		);
		await request(`/videos/${original.id}`, "PATCH", { folderId: folder.id, title: "Renamed original" });
		await request("/videos/bulk-update", "POST", {
			ids: [cut.id, sibling.id],
			patch: { folderId: folder.id },
		});

		const annotation = {
			v: 1,
			shapes: [
				{
					type: "pen",
					color: "red",
					width: 0.01,
					points: [
						[0.1, 0.2],
						[0.4, 0.5],
					],
				},
			],
		};
		const comment = (
			await request("/comments", "POST", {
				videoId: video.id,
				text: "Fix this frame",
				annotation,
				timestampSeconds: 2,
				range: { start: 2, end: 3 },
			})
		).comment;
		assert.deepEqual(comment.annotation, annotation);
		assert.equal((await request(`/comments?video=${video.id}&q=FIX`)).data.length, 1);
		await request("/comments", "POST", { videoId: video.id, parentId: comment.id, text: "Reply" });
		assert.equal((await request(`/comments/${comment.id}?expand=replies`)).comment.replies.data.length, 1);
		await request(`/comments/${comment.id}`, "PATCH", { resolved: true });
		assert.equal((await request(`/comments?video=${video.id}&status=resolved&topLevel=true`)).data.length, 1);
		assert.ok((await request("/search?q=fix&types=comments")).data.length > 0);
		const timeline = await app.request(`https://kinema.example/api/videos/${video.id}/timeline?format=csv`, {
			headers: { cookie: first.cookie.split(";")[0]! },
		});
		assert.equal(timeline.status, 200);
		assert.match(await timeline.text(), /Fix this frame/);
		const imported = await request(`/videos/${video.id}/timeline`, "POST", {
			format: "edl",
			frameRate: 24,
			content:
				"TITLE: Review\nFCM: NON-DROP FRAME\n001  AX V C 00:00:00:00 00:00:01:00 01:00:00:00 01:00:01:00\n* FROM CLIP NAME: Renamed original\n",
		});
		assert.equal(imported.matched.length, 1);
		assert.equal(imported.matched[0].video.id, original.id);
		assert.equal(
			(await pool.query("SELECT raw_id FROM video_links WHERE cut_id=$1", [video.id])).rows[0]!.raw_id,
			original.id,
		);
		await pool.query(
			"UPDATE videos SET mux_asset_id='cloud-fixture',mux_playback_id='cloud-playback' WHERE id=$1",
			[original.id],
		);
		await pool.query(
			"INSERT INTO proxy_renditions(video_id,mux_asset_id,resolution,status,requested_at,updated_at) VALUES($1,'cloud-fixture','720p','preparing',0,0)",
			[original.id],
		);
		await pool.query(
			"INSERT INTO video_files(video_id,role,status,key,filename,content_type,updated_at) VALUES($1,'source','ready','cloud/source.mov','source.mov','video/quicktime',0) ON CONFLICT(video_id,role) DO UPDATE SET key=excluded.key,status=excluded.status,filename=excluded.filename,content_type=excluded.content_type",
			[original.id],
		);
		const conform = await request("/conform", "POST", { videoIds: [original.id], originals: true });
		assert.equal(
			conform.data[0].original.url,
			`${sessions.origin}/api/videos/${original.id}/files/source/download`,
		);
		assert.equal(conform.data[0].proxy.url, null);
		assert.equal(conform.data[0].proxy.status, "unavailable");
		assert.equal(
			(await pool.query("SELECT last_polled_at FROM proxy_renditions WHERE video_id=$1", [original.id]))
				.rows[0]!.last_polled_at,
			null,
		);
		assert.ok((await request(`/folders/${folder.id}/conform`)).data.length);
		for (const format of ["csv", "ale"]) {
			const response = await app.request(
				`https://kinema.example/api/folders/${folder.id}/conform?format=${format}`,
				{ headers: { cookie: first.cookie.split(";")[0]! } },
			);
			assert.equal(response.status, 200);
			assert.match(await response.text(), /source.mov/);
		}
		const proxies = await app.request("https://kinema.example/api/conform/proxies", {
			method: "POST",
			headers: {
				cookie: first.cookie.split(";")[0]!,
				origin: sessions.origin,
				"x-csrf-token": first.csrfToken,
				"content-type": "application/json",
			},
			body: JSON.stringify({ videoIds: [original.id] }),
		});
		assert.equal(proxies.status, 501);

		await request(`/videos/${video.id}/views`);
		const versions = await Promise.all(
			Array.from({ length: 3 }, () => request(`/videos/${video.id}/versions`, "POST", {})),
		);
		assert.deepEqual(versions.map((v) => v.video.versionNumber).sort(), [2, 3, 4]);
		assert.equal((await request(`/videos/${video.id}?expand=versions,comments,folder`)).video.id, video.id);
		assert.equal((await request("/videos?sort=title")).data.length, 4);
		assert.equal((await request(`/videos/${video.id}/versions`)).data.length, 4);
		const variant = (await request(`/videos/${video.id}/variants`, "POST", { variant: "Warm" })).video;
		await request(`/videos/${variant.id}`, "PATCH", { picked: true });
		const order = [...versions.map((v) => v.video.id).reverse(), video.id];
		await request(`/videos/${video.id}/versions`, "PATCH", { order });
		assert.equal((await request(`/videos/${video.id}?expand=links,versions`)).video.versionNumber, 4);
		await request(`/comments/${comment.id}`, "PATCH", { annotation: null, text: "Updated note" });
		assert.equal((await request(`/comments/${comment.id}`)).comment.annotation, null);
		const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
		const start = await request(`/videos/${video.id}/attachments`, "POST", {
			filename: "drawing.png",
			contentType: "image/png",
			sizeBytes: png.length,
		});
		const upload = async (grant = first, origin = sessions.origin) =>
			app.request(start.upload.url, {
				method: "PUT",
				headers: { cookie: grant.cookie.split(";")[0]!, origin },
				body: png,
			});
		assert.equal((await upload(second)).status, 403);
		assert.equal((await upload(first, "https://evil.example")).status, 403);
		assert.equal((await upload()).status, 200);
		const done = await request(`/attachments/${start.attachment.id}/complete`, "POST", {
			commentId: comment.id,
		});
		assert.equal(done.attachment.status, "ready");
		const bytes = await app.request(done.attachment.url, {
			headers: { cookie: second.cookie.split(";")[0]!, range: "bytes=0-7" },
		});
		assert.equal(bytes.status, 206);
		assert.deepEqual(Buffer.from(await bytes.arrayBuffer()), png.subarray(0, 8));
		assert.equal((await request(`/comments/${comment.id}`)).comment.attachments.length, 1);
		const bad = await request(`/videos/${video.id}/attachments`, "POST", {
			filename: "fake.png",
			contentType: "image/png",
			sizeBytes: 3,
		});
		assert.equal(
			(
				await app.request(bad.upload.url, {
					method: "PUT",
					headers: { cookie: first.cookie.split(";")[0]!, origin: sessions.origin },
					body: "bad",
				})
			).status,
			200,
		);
		assert.equal(
			(
				await app.request(`https://kinema.example/api/attachments/${bad.attachment.id}/complete`, {
					method: "POST",
					headers: {
						cookie: first.cookie.split(";")[0]!,
						origin: sessions.origin,
						"x-csrf-token": first.csrfToken,
						"content-type": "application/json",
					},
					body: "{}",
				})
			).status,
			400,
		);
		const uploadId = await objects.start("multipart-test", 6, 3, "application/octet-stream");
		const part1 = await objects.part(uploadId, 1, new Response("abc").body!);
		const restarted = new PostgresObjectStore(pool, directory);
		assert.equal((await restarted.status(uploadId)).parts[0]!.etag, part1);
		const part2 = await restarted.part(uploadId, 2, new Response("def").body!);
		await assert.rejects(
			restarted.complete(uploadId, [
				{ partNumber: 1, etag: "wrong" },
				{ partNumber: 2, etag: part2 },
			]),
		);
		const complete = await restarted.complete(uploadId, [
			{ partNumber: 1, etag: part1 },
			{ partNumber: 2, etag: part2 },
		]);
		assert.equal(Number(complete.size_bytes), 6);
		assert.equal(
			(
				await restarted.complete(uploadId, [
					{ partNumber: 1, etag: part1 },
					{ partNumber: 2, etag: part2 },
				])
			).sha256,
			complete.sha256,
		);
		assert.equal(
			await (await restarted.serve("multipart-test", new Request("https://kinema.example/object"))).text(),
			"abcdef",
		);
		const aborted = await objects.start("aborted", 3, 3, "text/plain");
		await objects.abort(aborted);
		await assert.rejects(objects.part(aborted, 1, new Response("abc").body!));
		const index = new PostgresWatcherIndex(pool);
		await index.putWorkspace({
			id: "ws",
			root: directory,
			name: "Workspace",
			folderId: String(folder.id),
			folders: [],
		});
		const file = {
			workspaceId: "ws",
			relPath: "clip.mp4",
			size: 6,
			mtimeMs: 10,
			fingerprint: "hash-a",
			videoId: video.id,
			kind: "cut" as const,
			folder: "",
			stack: null,
			version: 1,
			variant: null,
			missing: false,
			error: null,
		};
		await index.putFile(file);
		await index.setFileMissing("ws", "clip.mp4", true);
		assert.equal((await new PostgresWatcherIndex(pool).missingByFingerprint("ws", "hash-a")).length, 1);
		await index.putVideo({
			videoId: video.id,
			workspaceId: "ws",
			relPath: file.relPath,
			kind: "cut",
			folder: "",
			stack: "stack",
			number: 1,
			generation: 0,
			variant: null,
			fingerprint: "hash-a",
			size: 6,
			mtimeMs: 10,
			uploaded: true,
			retired: false,
			createdAt: 1,
		});
		assert.equal((await index.stackVideos("ws", "", "stack"))[0]!.videoId, video.id);
		await assert.rejects(index.putFile({ ...file, relPath: "../escape" }));

		await request(`/videos/${video.id}`, "DELETE");
		const attachedTrash = (await request("/trash")).data.find((r: any) => r.rootId === video.id);
		assert.ok(await objects.head(`attachments/${video.id}/${start.attachment.id}/drawing.png`));
		await request(`/trash/${attachedTrash.id}/restore`, "POST", {});
		assert.equal((await request(`/comments/${comment.id}`)).comment.attachments.length, 1);
		const removable = (
			await request("/videos", "POST", { folderId: folder.id, kind: "cut", title: "Restore me" })
		).video;
		await request("/comments", "POST", { videoId: removable.id, text: "Preserved note" });
		await request(`/videos/${removable.id}`, "DELETE");
		const trashed = (await request("/trash")).data.find((r: any) => r.rootId === removable.id);
		assert.ok(trashed);
		await request(`/trash/${trashed.id}/restore`, "POST", {});
		assert.equal((await request(`/comments?video=${removable.id}`)).data[0].text, "Preserved note");
		const trashFolder = (await request("/folders", "POST", { name: "Disposable folder" })).folder;
		await pool.query("INSERT INTO host_project_members(project_id,user_id,role) VALUES($1,$2,'owner')", [
			trashFolder.id,
			first.session.userId,
		]);
		await request(`/folders/${trashFolder.id}`, "DELETE");
		const folderTrash = (await request("/trash")).data.find((r: any) => r.rootId === trashFolder.id);
		await request(`/trash/${folderTrash.id}/restore`, "POST", {});
		assert.equal(
			(await pool.query("SELECT role FROM host_project_members WHERE project_id=$1", [trashFolder.id]))
				.rows[0]!.role,
			"owner",
		);
		await request(`/folders/${trashFolder.id}`, "DELETE");
		await pool.query("UPDATE host_legacy_trash SET expires_at=0 WHERE root_id=$1", [trashFolder.id]);
		assert.equal((await maintainLegacyStores(pool, objects)).expiredTrash, 1);
		assert.equal((await objects.list("multipart")).objects.length, 1);

		const memberId = randomUUID();
		await pool.query(
			"INSERT INTO users(id,email,name,role,created_at) VALUES($1,'reviewer@example.com','Reviewer','member',0)",
			[memberId],
		);
		assert.equal(
			(await request(`/team/members/${memberId}`, "PATCH", { role: "viewer" })).member.role,
			"viewer",
		);
		await pool.query(
			"INSERT INTO host_device_sessions(id,user_id,token_hash,csrf_hash,device_name,expires_at) VALUES($1,$2,$3,$4,'Removed device',clock_timestamp()+interval '1 day')",
			[randomUUID(), memberId, randomUUID(), randomUUID()],
		);
		assert.equal((await request(`/team/members/${memberId}`, "DELETE")).removed, true);
		assert.ok(
			(await pool.query("SELECT revoked_at FROM host_device_sessions WHERE user_id=$1", [memberId])).rows[0]!
				.revoked_at,
		);
		assert.ok((await pool.query("SELECT removed_at FROM users WHERE id=$1", [memberId])).rows[0]!.removed_at);

		app = createLegacyService({
			pool,
			objects,
			sessions: new SessionService(pool, { origin: sessions.origin, setupToken: "s".repeat(32) }),
		});
		assert.equal((await request(`/comments/${comment.id}`, "GET", undefined, second)).comment.resolved, true);
		const eventPage = await request(`/events?video=${video.id}`, "GET", undefined, second);
		assert.ok(eventPage.data.some((event: any) => event.type === "comment.created"));
		const openStream = (grant = first) =>
			app.request("https://kinema.example/api/events/stream", {
				headers: { cookie: grant.cookie.split(";")[0]! },
			});
		const connections = await Promise.all(Array.from({ length: 6 }, () => openStream()));
		const readers = connections.map((response) => response.body!.getReader());
		const initial = await Promise.all(readers.map((reader) => reader.read()));
		const deferred = initial.map(({ value }) => new TextDecoder().decode(value).startsWith("retry:"));
		assert.equal(deferred.filter(Boolean).length, 3);
		for (const [index, reader] of readers.entries()) {
			if (deferred[index]) assert.equal((await reader.read()).done, true);
		}
		const other = (await openStream(second)).body!.getReader();
		assert.match(new TextDecoder().decode((await other.read()).value), /heartbeat/);
		await other.cancel();
		await Promise.all(readers.map((reader) => reader.cancel()));
		const stream = await app.request(
			`https://kinema.example/api/events/stream?video=${video.id}&cursor=${eventPage.nextCursor}`,
			{ headers: { cookie: first.cookie.split(";")[0]! } },
		);
		const reader = stream.body!.getReader();
		assert.match(new TextDecoder().decode((await reader.read()).value), /heartbeat/);
		await sessions.revoke(first.session.userId, first.session.id);
		assert.equal((await upload()).status, 401);
		assert.equal(
			(await app.request(done.attachment.url, { headers: { cookie: first.cookie.split(";")[0]! } })).status,
			401,
		);
		const closed = await Promise.race([
			reader.read(),
			new Promise<never>((_, reject) =>
				setTimeout(() => reject(new Error("Revoked stream did not close")), 2000),
			),
		]);
		assert.equal(closed.done, true);
		assert.equal(
			(
				await app.request("https://kinema.example/api/whoami", {
					headers: { cookie: first.cookie.split(";")[0]! },
				})
			).status,
			401,
		);
		await request("/whoami", "GET", undefined, second);
		assert.equal(
			(
				await app.request("https://kinema.example/api/videos", {
					method: "POST",
					headers: {
						cookie: second.cookie.split(";")[0]!,
						origin: "https://evil.example",
						"content-type": "application/json",
					},
					body: "{}",
				})
			).status,
			403,
		);
		assert.equal(
			(
				await app.request("https://kinema.example/api/storage", {
					headers: { cookie: second.cookie.split(";")[0]! },
				})
			).status,
			501,
		);
		await request(`/comments/${comment.id}`, "DELETE", undefined, second);
		assert.equal(
			(await pool.query("SELECT count(*) AS count FROM comments WHERE video_id=$1", [video.id])).rows[0]!
				.count,
			"0",
		);
		assert.equal(
			(await pool.query("SELECT id FROM comment_attachments WHERE id=$1", [start.attachment.id])).rows.length,
			0,
		);
		assert.equal(await objects.head(`attachments/${video.id}/${start.attachment.id}/drawing.png`), undefined);
		const repository = new HostRepository(pool);
		const sequence = await repository.createSequence(second.session.userId, {
			projectId: String(folder.id),
			name: "Reply mapping",
			width: 320,
			height: 180,
			rateNum: 24,
			rateDen: 1,
			startTimecode: "00:00:00:00",
			audioSampleRate: 48000,
		});
		const root = (
			await request(
				"/comments",
				"POST",
				{
					videoId: video.id,
					text: "Explain this cut",
				},
				second,
			)
		).comment;
		const submitted = await repository.submit({
			projectId: String(folder.id),
			sequenceId: String(sequence.id),
			requesterId: second.session.userId,
			action: "ask",
			idempotencyKey: "reply-mapping",
			instructions: "Explain this cut",
			expectedRevisionId: null,
			originalVideoId: video.id,
			originCommentId: root.id,
		});
		const linked = (await repository.getRequest(second.session.userId, String(submitted.id))).job as Row;
		const listed = (await request(`/comments?video=${video.id}`, "GET", undefined, second)).data;
		const botReply = listed.find((entry: any) => entry.author.id === "kinema-agent");
		assert.equal(botReply.agentJobId, linked.id);
		assert.equal(listed.find((entry: any) => entry.id === root.id).agentJobId, undefined);
		assert.equal(
			(await request(`/comments/${botReply.id}`, "GET", undefined, second)).comment.agentJobId,
			linked.id,
		);
		const expanded = (await request(`/comments/${root.id}?expand=replies`, "GET", undefined, second)).comment;
		assert.equal(expanded.replies.data[0].agentJobId, linked.id);
		const expandedVideo = (await request(`/videos/${video.id}?expand=comments`, "GET", undefined, second))
			.video;
		assert.equal(
			expandedVideo.comments.data.find((entry: any) => entry.id === botReply.id).agentJobId,
			linked.id,
		);
		const hits = (await request("/search?q=received&types=comments", "GET", undefined, second)).data;
		assert.equal(hits.find((entry: any) => entry.comment?.id === botReply.id)?.comment.agentJobId, linked.id);
		await repository.cancel(second.session.userId, String(submitted.id));
		assert.equal(
			(await request(`/comments/${botReply.id}`, "GET", undefined, second)).comment.agentJobId,
			linked.id,
		);
	} finally {
		await pool?.end();
		await admin.query(`DROP SCHEMA ${schema} CASCADE`);
		await admin.end();
		await rm(directory, { recursive: true, force: true });
	}
});

test("bot comment job mapping batches list, expanded reply, video and search shapes", async () => {
	const bot = (id: string, videoId = "video") => ({
		id,
		videoId,
		parentId: "root",
		author: { id: "kinema-agent" },
		text: "Received",
	});
	const human = { ...bot("human"), author: { id: "owner" } };
	const payload = {
		data: [human, bot("one"), { type: "comment", comment: bot("two") }],
		comment: { ...human, replies: { data: [bot("one"), bot("unlinked")] } },
		video: { comments: { data: [bot("two"), bot("one", "other-video")] } },
	};
	const calls: unknown[][] = [];
	const db: Queryable = {
		async query<T extends Row = Row>(sql: string, args: unknown[] = []) {
			assert.match(sql, /JOIN host_replies/);
			assert.match(sql, /JOIN host_jobs/);
			assert.match(sql, /c.author_id='kinema-agent'/);
			assert.match(sql, /v.project_id=q.project_id/);
			calls.push(args);
			return {
				rows: [
					{ id: "one", video_id: "video", job_id: "job-one" },
					{ id: "two", video_id: "video", job_id: "job-two" },
				] as unknown as T[],
				rowCount: 2,
			};
		},
	};
	assert.equal(await mapAgentComments(db, payload), true);
	assert.deepEqual(calls, [[["one", "two", "unlinked"]]]);
	assert.equal((payload.data[1] as Record<string, unknown>).agentJobId, "job-one");
	assert.equal((payload.comment.replies.data[0] as Record<string, unknown>).agentJobId, "job-one");
	assert.equal((payload.video.comments.data[0] as Record<string, unknown>).agentJobId, "job-two");
	assert.ok(!("agentJobId" in human));
	assert.ok(!("agentJobId" in payload.comment.replies.data[1]!));
	assert.ok(!("agentJobId" in payload.video.comments.data[1]!));
	assert.equal(await mapAgentComments(db, { data: [human] }), false);
	assert.equal(calls.length, 1);
});
