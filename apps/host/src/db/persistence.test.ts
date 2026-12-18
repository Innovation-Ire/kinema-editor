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
