import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { migrate } from "./migrate.ts";
import { type Client, type Pool, type QueryResult, type Row, requiredRow, transaction } from "./pool.ts";
import { HostRepository, type Submission, submissionHash } from "./repository.ts";

function fake(handler: (sql: string, args: unknown[]) => Row[] = () => []) {
	const calls: string[] = [];
	let released = 0;
	const query = async <T extends Row = Row>(sql: string, args: unknown[] = []): Promise<QueryResult<T>> => {
		calls.push(sql);
		const rows = handler(sql, args) as T[];
		return { rows, rowCount: rows.length };
	};
	const client: Client = {
		query,
		release: () => {
			released++;
		},
	};
	const pool: Pool = { query, connect: async () => client, end: async () => {} };
	return { pool, calls, released: () => released };
}

test("transactions commit and always release the checked-out native client", async () => {
	const db = fake();
	assert.equal(
		await transaction(db.pool, async (client) => {
			await client.query("SELECT 1");
			return 42;
		}),
		42,
	);
	assert.deepEqual(db.calls, ["BEGIN", "SELECT 1", "COMMIT"]);
	assert.equal(db.released(), 1);
});
test("transaction rollback preserves error and releases client", async () => {
	const db = fake();
	const error = new Error("write failed");
	await assert.rejects(
		transaction(db.pool, async () => {
			throw error;
		}),
		(actual) => actual === error,
	);
	assert.deepEqual(db.calls, ["BEGIN", "ROLLBACK"]);
	assert.equal(db.released(), 1);
});
test("migrations hold a transaction lock, record checksums and reject changed history", async () => {
	const directory = await mkdtemp(join(tmpdir(), "kinema-migrations-"));
	try {
		await writeFile(join(directory, "0001_test.sql"), "SELECT 1;");
		const db = fake();
		await migrate(db.pool, directory);
		assert.ok(db.calls.some((sql) => sql.includes("pg_advisory_xact_lock")));
		assert.ok(db.calls.includes("SELECT 1;"));
		assert.equal(db.calls.at(-1), "COMMIT");
		const mismatch = fake((sql) => (sql.startsWith("SELECT checksum") ? [{ checksum: "changed" }] : []));
		await assert.rejects(migrate(mismatch.pool, directory), /Applied migration changed/);
		assert.equal(mismatch.calls.at(-1), "ROLLBACK");
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
test("submission identity includes instructions and ignores object key order", () => {
	const input: Submission = {
		projectId: "p",
		sequenceId: "s",
		requesterId: "u",
		action: "ask",
		idempotencyKey: "key",
		instructions: "question",
		expectedRevisionId: null,
		selectedRange: { start: 1, end: 2 },
	};
	assert.equal(submissionHash(input), submissionHash({ ...input, selectedRange: { end: 2, start: 1 } }));
	assert.notEqual(submissionHash(input), submissionHash({ ...input, instructions: "different" }));
});
test("lost lease cannot be heartbeated, and progress is bounded", async () => {
	const db = fake();
	const repository = new HostRepository(db.pool);
	await assert.rejects(
		repository.heartbeat({ id: "job", workerId: "old", fence: "1" }, 0.5),
		/lease expired/,
	);
	assert.match(db.calls[0] ?? "", /fence=\$3/);
	assert.match(db.calls[0] ?? "", /lease_until>clock_timestamp/);
	await assert.rejects(
		repository.heartbeat({ id: "job", workerId: "old", fence: "1" }, 2),
		/Invalid heartbeat/,
	);
});
test("queue claims are skip-locked, ordered and exclude an active edit on the sequence", async () => {
	const db = fake();
	assert.equal(await new HostRepository(db.pool).claim("worker"), null);
	const sql = db.calls.find((sql) => sql.includes("SELECT j.*")) ?? "";
	assert.match(sql, /SKIP LOCKED/);
	assert.match(sql, /active.sequence_id=j.sequence_id/);
	assert.match(sql, /j.created_at,j.id/);
	assert.equal(db.calls.at(-1), "COMMIT");
});
test("candidate writes fail before SQL mutations for a revoked lease", async () => {
	const db = fake();
	const repository = new HostRepository(db.pool);
	await assert.rejects(
		repository.saveCandidate(
			{ id: "job", workerId: "old", fence: "1" },
			{ snapshot: {}, operations: [], media: [] },
		),
		/lease expired/,
	);
	assert.ok(!db.calls.some((sql) => sql.startsWith("INSERT")));
	assert.equal(db.calls.at(-1), "ROLLBACK");
});

test("required rows fail closed rather than asserting missing data exists", () => {
	assert.throws(() => requiredRow({ rows: [], rowCount: 0 }), /required row is missing/);
	assert.deepEqual(requiredRow({ rows: [{ id: "present" }], rowCount: 1 }), { id: "present" });
});

function replyFixture(action: Submission["action"] = "ask", video = true) {
	let request: Row | undefined;
	let reply: Row | undefined;
	let jobState = "running";
	const writes: { sql: string; args: unknown[] }[] = [];
	const db = fake((sql, args) => {
		if (sql.startsWith("SELECT id FROM users")) return [{ id: "user" }];
		if (sql.startsWith("SELECT id FROM projects")) return [{ id: "project" }];
		if (sql.startsWith("SELECT user_id FROM host_owner")) return [{ user_id: "user" }];
		if (sql.startsWith("SELECT * FROM host_sequences")) return [{ id: "sequence" }];
		if (sql.startsWith("SELECT id FROM videos")) return [{ id: "video" }];
		if (sql.startsWith("SELECT id,parent_id FROM comments")) return [{ id: "origin", parent_id: "root" }];
		if (sql.startsWith("SELECT id FROM comments")) return [{ id: "root" }];
		if (sql.startsWith("SELECT * FROM host_requests")) return request ? [request] : [];
		if (sql.startsWith("SELECT * FROM host_replies")) return reply ? [reply] : [];
		if (sql.startsWith("SELECT * FROM host_jobs")) {
			if (sql.includes("worker_id=$2") && jobState !== "running") return [];
			return [{ id: "job", request_id: request?.id, kind: action, state: jobState }];
		}
		if (/^(INSERT|UPDATE|WITH cursor)/.test(sql)) writes.push({ sql, args });
		if (sql.startsWith("INSERT INTO host_requests")) {
			request = {
				id: args[0],
				project_id: args[1],
				requester_id: args[3],
				action: args[4],
				input_hash: args[6],
				original_video_id: args[10],
				parent_comment_id: args[11],
				origin_comment_id: args[14],
			};
			return [request];
		}
		if (sql.startsWith("INSERT INTO host_replies"))
			reply = {
				request_id: args[0],
				comment_id: args[1],
				body: args[2],
				result: JSON.parse(String(args[3])),
			};
		if (sql.startsWith("UPDATE host_replies")) {
			assert.equal(args[0], reply?.request_id);
			reply = { ...reply, body: args[1], result: JSON.parse(String(args[2])) };
		}
		if (sql.startsWith("UPDATE host_jobs SET state='cancelled'")) jobState = "cancelled";
		if (sql.startsWith("UPDATE host_jobs SET state=$2")) jobState = String(args[1]);
		return [];
	});
	const input: Submission = {
		projectId: "project",
		sequenceId: "sequence",
		requesterId: "user",
		action,
		idempotencyKey: "reply",
		instructions: "Please review",
		expectedRevisionId: null,
		...(video ? { originalVideoId: "video", originCommentId: "origin" } : {}),
	};
	return { repository: new HostRepository(db.pool), input, writes, reply: () => reply, calls: db.calls };
}

const replyLease = { id: "job", workerId: "worker", fence: "1" };

test("submission acknowledges once in the normalized origin thread and finalizes the same reply", async () => {
	const fixture = replyFixture();
	const request = await fixture.repository.submit(fixture.input);
	const acknowledgement = { ...fixture.reply() };
	assert.match(String(acknowledgement.body), /without making changes/);
	assert.equal((await fixture.repository.submit(fixture.input)).id, request.id);
	assert.equal(fixture.writes.filter(({ sql }) => sql.startsWith("INSERT INTO host_replies")).length, 1);
	const comment = fixture.writes.find(({ sql }) => sql.startsWith("INSERT INTO comments"));
	assert.equal(comment?.args[2], "root");
	await fixture.repository.finish(replyLease, "completed", "Here is the answer.");
	assert.equal(fixture.reply()?.comment_id, acknowledgement.comment_id);
	assert.equal(fixture.reply()?.body, "Here is the answer.");
	assert.equal(fixture.writes.filter(({ sql }) => sql.startsWith("INSERT INTO comments")).length, 1);
	assert.deepEqual(
		fixture.writes
			.filter(({ sql }) => sql.startsWith("INSERT INTO events"))
			.map(({ args }) => [args[0], args[2], args[3]]),
		[
			["comment.created", acknowledgement.comment_id, request.id],
			["comment.updated", acknowledgement.comment_id, request.id],
		],
	);
	await assert.rejects(fixture.repository.finish(replyLease, "completed", "Duplicate"), /lease expired/);
});

test("composer replies persist without creating video comments and retain failure outcomes", async () => {
	const fixture = replyFixture("ask", false);
	await fixture.repository.submit(fixture.input);
	assert.equal(fixture.reply()?.comment_id, null);
	await fixture.repository.finish(replyLease, "failed", "Unable to complete this request.", {
		code: "failed",
	});
	assert.equal(fixture.reply()?.body, "Unable to complete this request.");
	assert.deepEqual(fixture.reply()?.result, { code: "failed" });
	assert.ok(
		!fixture.writes.some(
			({ sql }) => sql.startsWith("INSERT INTO comments") || sql.startsWith("INSERT INTO events"),
		),
	);
});

test("cancellation updates the acknowledgement once and fences late worker replies", async () => {
	const fixture = replyFixture("edit");
	const request = await fixture.repository.submit(fixture.input);
	const commentId = fixture.reply()?.comment_id;
	await fixture.repository.cancel("user", String(request.id));
	await fixture.repository.cancel("user", String(request.id));
	assert.equal(fixture.reply()?.comment_id, commentId);
	assert.equal(fixture.reply()?.body, "This request was cancelled.");
	assert.deepEqual(fixture.reply()?.result, { code: "cancelled" });
	assert.equal(fixture.writes.filter(({ sql }) => sql.startsWith("UPDATE host_replies")).length, 1);
	await assert.rejects(fixture.repository.finish(replyLease, "failed", "Late error"), /cancelled/);
	assert.equal(fixture.reply()?.body, "This request was cancelled.");
});

test("restore and export submissions do not gain editor acknowledgements", async () => {
	for (const action of ["restore", "export"] as const) {
		const fixture = replyFixture(action);
		await fixture.repository.submit(fixture.input);
		assert.equal(fixture.reply(), undefined);
		assert.ok(!fixture.writes.some(({ sql }) => sql.startsWith("INSERT INTO comments")));
	}
});

test("reply-producing transactions acquire legacy ordering before any row or stack locks", async () => {
	const db = fake();
	const repository = new HostRepository(db.pool);
	const operations = [
		() => repository.submit(replyFixture().input),
		() => repository.claim("worker"),
		() => repository.finish(replyLease, "failed", "Failed"),
		() => repository.cancel("user", "request"),
		() =>
			repository.publish(replyLease, {
				artifactId: "artifact",
				body: "Done",
				title: "Cut",
				durationSeconds: 1,
				sourceVideoIds: [],
			}),
	];
	for (const operation of operations) {
		db.calls.length = 0;
		await operation().catch(() => {});
		assert.deepEqual(db.calls.slice(0, 2), ["BEGIN", "SELECT pg_advisory_xact_lock(1381191254)"]);
	}
});
