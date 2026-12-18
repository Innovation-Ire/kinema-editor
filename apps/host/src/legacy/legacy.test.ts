import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createPool, type Pool } from "../db/pool.ts";
import { migrate } from "../db/migrate.ts";
import { SessionService } from "../security/sessions.ts";
import { createLegacyService } from "./service.ts";
import { LegacyDatabase } from "./database.ts";
import { postgresSql } from "./sql.ts";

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
	const schema = `legacy_${randomUUID().replaceAll("-", "")}`;
	let pool: Pool | undefined;
	try {
		await admin.query(`CREATE SCHEMA ${schema}`);
		const scoped = new URL(url!);
		scoped.searchParams.set("options", `-c search_path=${schema}`);
		pool = createPool(scoped.toString());
		await migrate(pool);
		const compatibility = new LegacyDatabase(pool);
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
		let app = createLegacyService({ pool, sessions });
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
		await request(`/videos/${video.id}/views`);
		const versions = await Promise.all(
			Array.from({ length: 3 }, () => request(`/videos/${video.id}/versions`, "POST", {})),
		);
		assert.deepEqual(versions.map((v) => v.video.versionNumber).sort(), [2, 3, 4]);
		assert.equal((await request(`/videos/${video.id}?expand=versions,comments,folder`)).video.id, video.id);
		assert.equal((await request("/videos?sort=title")).data.length, 1);
		assert.equal((await request(`/videos/${video.id}/versions`)).data.length, 4);
		const variant = (await request(`/videos/${video.id}/variants`, "POST", { variant: "Warm" })).video;
		await request(`/videos/${variant.id}`, "PATCH", { picked: true });
		const order = [...versions.map((v) => v.video.id).reverse(), video.id];
		await request(`/videos/${video.id}/versions`, "PATCH", { order });
		assert.equal((await request(`/videos/${video.id}?expand=links,versions`)).video.versionNumber, 4);
		await request(`/comments/${comment.id}`, "PATCH", { annotation: null, text: "Updated note" });
		assert.equal((await request(`/comments/${comment.id}`)).comment.annotation, null);
		app = createLegacyService({
			pool,
			sessions: new SessionService(pool, { origin: sessions.origin, setupToken: "s".repeat(32) }),
		});
		assert.equal((await request(`/comments/${comment.id}`, "GET", undefined, second)).comment.resolved, true);
		const eventPage = await request(`/events?video=${video.id}`, "GET", undefined, second);
		assert.ok(eventPage.data.some((event: any) => event.type === "comment.created"));
		const stream = await app.request(
			`https://kinema.example/api/events/stream?cursor=${eventPage.nextCursor}`,
			{ headers: { cookie: first.cookie.split(";")[0]! } },
		);
		const reader = stream.body!.getReader();
		await reader.read();
		await sessions.revoke(first.session.userId, first.session.id);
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
		assert.equal((await pool.query("SELECT count(*) AS count FROM comments")).rows[0]!.count, "0");
	} finally {
		await pool?.end();
		await admin.query(`DROP SCHEMA ${schema} CASCADE`);
		await admin.end();
	}
});
