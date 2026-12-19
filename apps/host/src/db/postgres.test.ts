import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { SessionService } from "../security/sessions.ts";
import { migrate } from "./migrate.ts";
import { createPool, type Pool, requiredRow, transaction } from "./pool.ts";
import { appendEvent, HostRepository, type Submission } from "./repository.ts";

const connectionString = process.env.HOST_TEST_DATABASE_URL;
// This suite requires real PostgreSQL. It never substitutes an in-memory SQL emulator.
test("native PostgreSQL restart, concurrency, fencing, atomic publication and revocable sessions", {
	skip: !connectionString,
}, async () => {
	const admin = createPool(connectionString!);
	const schema = `kinema_test_${randomUUID().replaceAll("-", "")}`;
	let pool: Pool | undefined;
	try {
		await admin.query(`CREATE SCHEMA ${schema}`);
		const url = new URL(connectionString!);
		url.searchParams.set("options", `-c search_path=${schema}`);
		pool = createPool(url.toString());
		await migrate(pool);
		await migrate(pool);
		let repository = new HostRepository(pool);
		const security = new SessionService(pool, {
			origin: "https://kinema.example",
			setupToken: "s".repeat(32),
		});
		const owner = await security.bootstrap(
			{
				setupToken: "s".repeat(32),
				email: "owner@example.com",
				name: "Owner",
				password: "test correct horse battery",
			},
			"peer",
		);
		await assert.rejects(
			security.bootstrap(
				{
					setupToken: "s".repeat(32),
					email: "other@example.com",
					name: "Other",
					password: "test correct horse battery",
				},
				"peer",
			),
			/already configured/,
		);
		const device1 = await security.login("owner@example.com", "test correct horse battery", "Mac", "peer");
		assert.equal(requiredRow(await pool.query("SELECT count(*) AS count FROM projects")).count, "1");
		const device2 = await security.login(
			"owner@example.com",
			"test correct horse battery",
			"Browser",
			"peer",
		);
		assert.equal((await security.authenticateToken(device1.token)).userId, owner);
		const reloaded = await security.authenticateToken(device2.token);
		assert.equal(security.csrf(reloaded), device2.csrfToken);
		const restartedSecurity = new SessionService(pool, {
			origin: "https://kinema.example",
			setupToken: "s".repeat(32),
		});
		assert.equal(restartedSecurity.csrf(reloaded), device2.csrfToken);
		security.assertCsrf(
			new Request("https://kinema.example/api/editor/requests", {
				method: "POST",
				headers: { origin: "https://kinema.example", "x-csrf-token": security.csrf(reloaded) },
			}),
			reloaded,
		);
		await security.revoke(owner, device1.session.id);
		await assert.rejects(security.authenticateToken(device1.token), /revoked/);
		assert.equal((await security.authenticateToken(device2.token)).userId, owner);
		const stored = requiredRow(
			await pool.query("SELECT token_hash,csrf_hash FROM host_device_sessions WHERE id=$1", [
				device2.session.id,
			]),
		);
		assert.notEqual(stored.token_hash, device2.token);
		assert.notEqual(stored.csrf_hash, device2.csrfToken);
		await pool.query("INSERT INTO teams(id,name,slug,created_at) VALUES('team','Team','team',0)");
		await pool.query(
			"INSERT INTO projects(id,team_id,name,created_at,updated_at) VALUES('project','team','Project',0,0)",
		);
		const sequence = await repository.createSequence(owner, {
			projectId: "project",
			name: "Cut",
			width: 1920,
			height: 1080,
			rateNum: 24000,
			rateDen: 1001,
			startTimecode: "01:00:00:00",
			audioSampleRate: 48000,
		});
		await pool.query(
			"INSERT INTO host_discussion(id,sequence_id,author_id,revision_id,body,idempotency_key) VALUES('discussion',$1,$2,NULL,'An ordinary comment','discussion-key')",
			[sequence.id, owner],
		);
		assert.equal(requiredRow(await pool.query("SELECT count(*) AS count FROM host_jobs")).count, "0");
		await assert.rejects(
			pool.query(
				"INSERT INTO host_discussion(id,sequence_id,author_id,body,idempotency_key) VALUES('duplicate-discussion',$1,$2,'Retry','discussion-key')",
				[sequence.id, owner],
			),
			/unique constraint/,
		);
		await assert.rejects(
			pool.query(
				"INSERT INTO host_discussion(id,sequence_id,author_id,body,idempotency_key) VALUES('empty-discussion',$1,$2,'   ','empty-key')",
				[sequence.id, owner],
			),
			/check constraint/,
		);
		await pool.query(
			"INSERT INTO videos(id,project_id,kind,title,status,resolution_tier,version_stack_id,version_number,uploaded_by_id,created_at,updated_at) VALUES('source-video','project','raw','Source','ready','1080p','source-stack',1,$1,0,0)",
			[owner],
		);
		await pool.query(
			"INSERT INTO comments(id,video_id,author_id,text,timestamp_seconds,created_at,updated_at) VALUES('original-comment','source-video',$1,'Please edit',12,0,0)",
			[owner],
		);
		const base: Submission = {
			projectId: "project",
			sequenceId: String(sequence.id),
			requesterId: owner,
			action: "edit",
			idempotencyKey: "one",
			instructions: "Make a cut",
			expectedRevisionId: null,
			originalVideoId: "source-video",
			parentCommentId: "original-comment",
		};
		const legacyWriter = await pool.connect();
		const botWriter = await pool.connect();
		let pending: Promise<unknown> | undefined;
		try {
			await legacyWriter.query("BEGIN");
			await legacyWriter.query("SELECT pg_advisory_xact_lock(1381191254)");
			const pid = requiredRow(await botWriter.query("SELECT pg_backend_pid() AS pid")).pid;
			const blockedRepository = new HostRepository({
				query: pool.query.bind(pool),
				end: async () => {},
				connect: async () => ({ query: botWriter.query.bind(botWriter), release: () => {} }),
			});
			pending = blockedRepository.submit(base);
			let blocked = false;
			for (let attempt = 0; attempt < 200; attempt++) {
				blocked =
					requiredRow(await pool.query("SELECT cardinality(pg_blocking_pids($1))>0 AS blocked", [pid]))
						.blocked === true;
				if (blocked) break;
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			assert.equal(blocked, true, "bot submission must wait for the legacy event writer");
			assert.equal(
				requiredRow(
					await pool.query("SELECT count(*) AS count FROM host_requests WHERE idempotency_key='one'"),
				).count,
				"0",
			);
			const before = requiredRow(
				await legacyWriter.query(
					"INSERT INTO events(team_id,type,created_at,project_id,data) VALUES('team','comment.updated',0,'project','{}') RETURNING id",
				),
			);
			await legacyWriter.query("COMMIT");
			await pending;
			const after = requiredRow(
				await pool.query(
					"SELECT e.id FROM events e JOIN host_replies r ON r.comment_id=e.comment_id JOIN host_requests q ON q.id=r.request_id WHERE q.idempotency_key='one'",
				),
			);
			assert.ok(BigInt(String(after.id)) > BigInt(String(before.id)));
		} finally {
			await legacyWriter.query("ROLLBACK");
			await pending?.catch(() => {});
			legacyWriter.release();
			botWriter.release();
		}
		const [first, retry] = await Promise.all([repository.submit(base), repository.submit(base)]);
		assert.equal(first.id, retry.id);
		const acknowledgement = requiredRow(
			await pool.query("SELECT * FROM host_replies WHERE request_id=$1", [first.id]),
		);
		assert.match(String(acknowledgement.body), /received your edit request/);
		assert.equal(
			requiredRow(
				await pool.query("SELECT count(*) AS count FROM host_replies WHERE request_id=$1", [first.id]),
			).count,
			"1",
		);
		await assert.rejects(repository.submit({ ...base, instructions: "different" }), /different input/);
		await repository.submit({ ...base, idempotencyKey: "two" });
		const [claim1, claim2] = await Promise.all([
			repository.claim("worker-one"),
			repository.claim("worker-two"),
		]);
		const active = claim1 ?? claim2;
		assert.ok(active);
		assert.equal([claim1, claim2].filter(Boolean).length, 1);
		const oldLease = active.lease;
		await pool.query("UPDATE host_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [
			oldLease.id,
		]);
		const resumed = await repository.claim("restarted-worker");
		assert.ok(resumed);
		assert.equal(resumed.id, active.id);
		assert.ok(BigInt(resumed.lease.fence) > BigInt(oldLease.fence));
		await assert.rejects(repository.heartbeat(oldLease, 0.2), /lease expired/);
		const provenance = {
			explanation: "Choose the inspected wide shot",
			selections: [{ mediaId: "source-video", reason: "Continuous dialogue", sourceIn: 24, sourceOut: 48 }],
		};
		const candidate = { snapshot: { tracks: [] }, operations: [], media: [], result: provenance };
		const revision = await repository.saveCandidate(resumed.lease, candidate);
		assert.deepEqual(
			requiredRow(await pool.query("SELECT result FROM host_requests WHERE id=$1", [first.id])).result,
			provenance,
		);
		await assert.rejects(
			repository.saveCandidate(resumed.lease, {
				...candidate,
				result: { ...provenance, explanation: "Changed explanation" },
			}),
			/different saved provenance/,
		);
		await pool.query("UPDATE host_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [
			resumed.id,
		]);
		const recovered = await repository.claim("provenance-recovery");
		assert.ok(recovered);
		assert.deepEqual((recovered.request as Record<string, unknown>).result, provenance);
		resumed.lease = recovered.lease;
		assert.equal(
			(await repository.saveCandidate(resumed.lease, { snapshot: { tracks: [] }, operations: [], media: [] }))
				.id,
			revision.id,
		);
		assert.deepEqual(
			requiredRow(await pool.query("SELECT result FROM host_requests WHERE id=$1", [first.id])).result,
			provenance,
		);
		await assert.rejects(
			pool.query("UPDATE host_revisions SET snapshot='{}' WHERE id=$1", [revision.id]),
			/immutable/,
		);
		const artifact = await repository.recordArtifact(resumed.lease, {
			revisionId: String(revision.id),
			profile: { format: "mp4" },
			localPath: "/private/test.mp4",
			sha256: "a".repeat(64),
			sizeBytes: "4294967297",
			validation: { valid: true },
		});
		await assert.rejects(
			repository.recordArtifact(resumed.lease, {
				revisionId: String(revision.id),
				profile: { format: "mp4" },
				localPath: "/private/test.mp4",
				sha256: "b".repeat(64),
				sizeBytes: "4294967297",
				validation: { valid: true },
			}),
			/different content/,
		);
		const publishInput = {
			artifactId: String(artifact.id),
			body: "Done",
			title: "Cut",
			durationSeconds: 10,
			sourceVideoIds: ["source-video"],
		};
		// A late source failure occurs after the cut insert; the entire publication must roll back.
		await assert.rejects(
			repository.publish(resumed.lease, { ...publishInput, sourceVideoIds: ["not-in-project"] }),
			/outside project/,
		);
		assert.equal(
			requiredRow(await pool.query("SELECT count(*) AS count FROM videos WHERE kind='cut'")).count,
			"0",
		);
		assert.equal(
			requiredRow(await pool.query("SELECT head_revision_id FROM host_sequences WHERE id=$1", [sequence.id]))
				.head_revision_id,
			null,
		);
		const publication = await repository.publish(resumed.lease, publishInput);
		assert.equal((await repository.publish(resumed.lease, publishInput)).video_id, publication.video_id);
		assert.deepEqual(
			(
				requiredRow(await pool.query("SELECT result FROM host_requests WHERE id=$1", [first.id])).result as {
					detail: unknown;
				}
			).detail,
			provenance,
		);
		assert.equal(requiredRow(await pool.query("SELECT count(*) AS count FROM host_replies")).count, "2");
		assert.equal(
			requiredRow(await pool.query("SELECT comment_id FROM host_replies WHERE request_id=$1", [first.id]))
				.comment_id,
			acknowledgement.comment_id,
		);
		const reply = requiredRow(
			await pool.query(
				"SELECT c.* FROM comments c JOIN host_replies r ON r.comment_id=c.id WHERE r.request_id=$1",
				[first.id],
			),
		);
		assert.equal(reply.video_id, "source-video");
		assert.equal(reply.parent_id, "original-comment");
		assert.equal(reply.author_id, "kinema-agent");
		assert.equal(reply.text, "Done");
		const replyEvents = (
			await pool.query("SELECT type,data FROM events WHERE comment_id=$1 ORDER BY id", [reply.id])
		).rows;
		assert.deepEqual(
			replyEvents.map((event) => event.type),
			["comment.created", "comment.updated"],
		);
		assert.ok(replyEvents.every((event) => (event.data as { requestId: unknown }).requestId === first.id));
		assert.equal(
			requiredRow(await pool.query("SELECT raw_id FROM video_links WHERE cut_id=$1", [publication.video_id]))
				.raw_id,
			"source-video",
		);
		assert.equal(
			requiredRow(
				await pool.query("SELECT status FROM video_files WHERE video_id=$1", [publication.video_id]),
			).status,
			"ready",
		);
		assert.equal(
			requiredRow(await pool.query("SELECT size_bytes FROM host_artifacts WHERE id=$1", [artifact.id]))
				.size_bytes,
			"4294967297",
		);
		// The queued competing request retains its original target; it cannot silently overwrite the head.
		assert.equal(await repository.claim("next-worker"), null);
		assert.equal(
			requiredRow(await pool.query("SELECT state FROM host_requests WHERE idempotency_key='two'")).state,
			"awaiting_clarification",
		);
		const stale = requiredRow(
			await pool.query("SELECT result FROM host_requests WHERE idempotency_key='two'"),
		);
		assert.deepEqual(stale.result, {
			code: "stale_revision",
			originalRevisionId: null,
			latestRevisionId: revision.id,
		});
		const followInput: Submission = {
			projectId: "project",
			sequenceId: String(sequence.id),
			requesterId: owner,
			action: "edit",
			idempotencyKey: "follow-up",
			instructions: "Keep half a second more",
			expectedRevisionId: null,
			followUpRequestId: String(first.id),
		};
		const follow = await repository.submit(followInput);
		assert.equal(follow.original_video_id, "source-video");
		assert.equal(follow.parent_comment_id, "original-comment");
		assert.equal(follow.origin_comment_id, "original-comment");
		assert.equal(follow.original_revision_id, revision.id);
		assert.equal((await repository.submit(followInput)).id, follow.id);
		await assert.rejects(
			repository.submit({
				...followInput,
				idempotencyKey: "bad-thread",
				originalVideoId: String(publication.video_id),
			}),
			/cannot move/,
		);
		await repository.cancel(owner, String(follow.id));
		await pool.query(
			"INSERT INTO comments(id,video_id,author_id,text,timestamp_seconds,created_at,updated_at) VALUES('cut-comment',$1,$2,'Cut note',1,0,0)",
			[publication.video_id, owner],
		);
		await pool.query(
			"INSERT INTO comments(id,video_id,parent_id,author_id,text,timestamp_seconds,created_at,updated_at) VALUES('cut-reply',$1,'cut-comment',$2,'More detail',1,0,0)",
			[publication.video_id, owner],
		);
		const originInput: Submission = {
			...followInput,
			followUpRequestId: undefined,
			idempotencyKey: "explicit-origin",
			originalVideoId: String(publication.video_id),
			originCommentId: "cut-reply",
			originRevisionId: String(revision.id),
			expectedRevisionId: String(revision.id),
		};
		const origin = await repository.submit(originInput);
		assert.equal(origin.origin_comment_id, "cut-reply");
		assert.equal(origin.parent_comment_id, "cut-comment");
		assert.equal(origin.origin_revision_id, revision.id);
		const originReply = requiredRow(
			await pool.query(
				"SELECT c.* FROM comments c JOIN host_replies r ON r.comment_id=c.id WHERE r.request_id=$1",
				[origin.id],
			),
		);
		assert.equal(originReply.parent_id, "cut-comment");
		assert.notEqual(originReply.id, acknowledgement.comment_id);
		await repository.cancel(owner, String(origin.id));
		assert.equal(
			requiredRow(await pool.query("SELECT text FROM comments WHERE id=$1", [reply.id])).text,
			"Done",
		);
		await assert.rejects(
			repository.submit({
				...originInput,
				idempotencyKey: "bad-origin",
				originalVideoId: "source-video",
				originCommentId: undefined,
			}),
			/Origin revision/,
		);
		await assert.rejects(
			repository.submit({
				...originInput,
				idempotencyKey: "missing-origin",
				originRevisionId: "missing-revision",
			}),
			/Origin revision/,
		);
		await assert.rejects(
			repository.submit({
				...originInput,
				idempotencyKey: "wrong-parent",
				parentCommentId: "original-comment",
			}),
			/different thread/,
		);
		const ask = await repository.submit({
			...base,
			action: "ask",
			idempotencyKey: "question",
			expectedRevisionId: String(revision.id),
		});
		const question = await repository.claim("question-worker");
		assert.ok(question);
		await assert.rejects(
			repository.saveCandidate(question.lease, { snapshot: {}, operations: [], media: [] }),
			/cannot save/,
		);
		await repository.finish(question.lease, "completed", "An answer");
		assert.equal(
			requiredRow(await pool.query("SELECT head_revision_id FROM host_sequences WHERE id=$1", [sequence.id]))
				.head_revision_id,
			revision.id,
		);
		const cancelling = await repository.submit({
			...base,
			idempotencyKey: "cancel",
			expectedRevisionId: String(revision.id),
		});
		const cancelled = await repository.claim("cancel-worker");
		assert.ok(cancelled);
		await repository.cancel(owner, String(cancelling.id));
		await repository.cancel(owner, String(cancelling.id));
		await assert.rejects(repository.heartbeat(cancelled.lease, 0.5), /cancelled/);
		await assert.rejects(repository.finish(cancelled.lease, "failed", "Late failure"), /cancelled/);
		const cancellationReply = requiredRow(
			await pool.query("SELECT * FROM host_replies WHERE request_id=$1", [cancelling.id]),
		);
		assert.equal(cancellationReply.body, "This request was cancelled.");
		assert.deepEqual(cancellationReply.result, { code: "cancelled" });
		assert.equal(
			requiredRow(
				await pool.query(
					"SELECT count(*) AS count FROM events WHERE comment_id=$1 AND type='comment.updated'",
					[cancellationReply.comment_id],
				),
			).count,
			"1",
		);
		const composer = await repository.submit({
			projectId: "project",
			sequenceId: String(sequence.id),
			requesterId: owner,
			action: "ask",
			idempotencyKey: "composer-question",
			instructions: "Explain the current cut",
			expectedRevisionId: String(revision.id),
		});
		const composerReply = requiredRow(
			await pool.query("SELECT * FROM host_replies WHERE request_id=$1", [composer.id]),
		);
		assert.equal(composerReply.comment_id, null);
		assert.match(String(composerReply.body), /without making changes/);
		const failed = await repository.claim("failed-worker");
		assert.ok(failed);
		await repository.finish(failed.lease, "failed", "The request could not be completed.", {
			code: "provider_unavailable",
		});
		await assert.rejects(repository.finish(failed.lease, "failed", "Duplicate failure"), /lease expired/);
		// Closing every connection simulates a host restart, without resetting persisted state.
		await pool.end();
		pool = createPool(url.toString());
		repository = new HostRepository(pool);
		assert.equal(
			requiredRow(await pool.query("SELECT state FROM host_requests WHERE id=$1", [ask.id])).state,
			"completed",
		);
		const restoredReply = (await repository.getRequest(owner, String(composer.id))).reply as Record<
			string,
			unknown
		>;
		assert.equal(restoredReply.body, "The request could not be completed.");
		assert.equal(restoredReply.comment_id, null);
		assert.deepEqual(restoredReply.result, { code: "provider_unavailable" });
		assert.equal((await repository.getRequest(owner, String(cancelling.id))).state, "cancelled");
		const events = await repository.events(owner, "project", "0");
		assert.ok(events.length > 0);
		assert.ok(
			events.every(
				(event, index) => index === 0 || BigInt(String(event.id)) > BigInt(String(events[index - 1]?.id)),
			),
		);
		await transaction(pool, (db) => appendEvent(db, "project", "test.event", {}));
		const later = await repository.events(owner, "project", String(events.at(-1)!.id));
		assert.equal(later.length, 1);
		const revocation = await repository.submit({
			...base,
			idempotencyKey: "revoke",
			expectedRevisionId: String(revision.id),
		});
		const revoked = await repository.claim("revoked-worker");
		assert.ok(revoked);
		await pool.query("UPDATE users SET removed_at=1 WHERE id=$1", [owner]);
		await assert.rejects(repository.authorizeTool(revoked.lease, true), /Access revoked/);
		await assert.rejects(
			repository.saveCandidate(revoked.lease, { snapshot: {}, operations: [], media: [] }),
			/Access revoked/,
		);
		assert.equal(revocation.state, "queued");
	} finally {
		await pool?.end();
		await admin.query(`DROP SCHEMA ${schema} CASCADE`);
		await admin.end();
	}
});
