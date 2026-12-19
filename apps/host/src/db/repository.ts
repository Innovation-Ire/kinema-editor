import { createHash, randomUUID } from "node:crypto";
import { type Client, type Pool, type Queryable, type Row, requiredRow, transaction } from "./pool.ts";

export class HostError extends Error {
	readonly code: string;
	readonly status: number;
	constructor(code: string, message: string, status = 409) {
		super(message);
		this.code = code;
		this.status = status;
	}
}
export type Action = "ask" | "edit" | "restore" | "export";
export type Lease = { id: string; workerId: string; fence: string };
export type Submission = {
	projectId: string;
	sequenceId: string;
	requesterId: string;
	action: Action;
	idempotencyKey: string;
	instructions: string;
	expectedRevisionId: string | null;
	targetRevisionId?: string;
	originalVideoId?: string;
	reviewAnchor?: { seconds: number; end: number | null };
	parentCommentId?: string;
	originCommentId?: string;
	originRevisionId?: string | null;
	selectedRange?: unknown;
	followUpRequestId?: string;
	profile?: unknown;
};
export type CandidateResult = { explanation: string; selections: unknown[] };
export type MediaReference = { id: string; sha256: string };
export type ArtifactInput = {
	id?: string;
	revisionId: string;
	profile: unknown;
	localPath: string;
	sha256: string;
	sizeBytes: string;
	validation: { valid: true; [key: string]: unknown };
};

function canonical(value: unknown): string {
	if (value === undefined) return "null";
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	return `{${Object.entries(value)
		.filter(([, v]) => v !== undefined)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
		.join(",")}}`;
}
export function submissionHash(input: Submission): string {
	return createHash("sha256").update(canonical(input)).digest("hex");
}

/** Call inside the mutation transaction so revocation cannot race a publication. */
export async function assertProjectAccess(
	db: Queryable,
	userId: string,
	projectId: string,
	action: Action | "read" | "download",
): Promise<void> {
	const user = (await db.query("SELECT id FROM users WHERE id=$1 AND removed_at IS NULL FOR SHARE", [userId]))
		.rows[0];
	if (!user) throw new HostError("forbidden", "Access revoked", 403);
	const project = (await db.query("SELECT id FROM projects WHERE id=$1 FOR SHARE", [projectId])).rows[0];
	if (!project) throw new HostError("not_found", "Project not found", 404);
	const owner = (await db.query("SELECT user_id FROM host_owner WHERE user_id=$1 FOR SHARE", [userId]))
		.rows[0];
	if (owner) return;
	const member = (
		await db.query(
			"SELECT role,can_download FROM host_project_members WHERE project_id=$1 AND user_id=$2 FOR SHARE",
			[projectId, userId],
		)
	).rows[0];
	const allowed =
		member &&
		(action === "read" ||
			action === "ask" ||
			(action === "download" || action === "export"
				? member.can_download === true
				: ["owner", "editor"].includes(String(member.role))));
	if (!allowed) throw new HostError("forbidden", "Project permission denied", 403);
}

export async function appendEvent(
	db: Queryable,
	projectId: string,
	type: string,
	data: unknown,
): Promise<void> {
	// A transactional clock prevents reconnect cursors skipping an earlier, uncommitted event.
	await db.query(
		`WITH cursor AS (UPDATE host_event_clock SET value=value+1 WHERE singleton RETURNING value)
  INSERT INTO host_events(id,project_id,type,data) SELECT value,$1,$2,$3::jsonb FROM cursor`,
		[projectId, type, JSON.stringify(data)],
	);
}

export class HostRepository {
	readonly pool: Pool;
	constructor(pool: Pool) {
		this.pool = pool;
	}

	async createSequence(
		userId: string,
		input: {
			id?: string;
			projectId: string;
			name: string;
			width: number;
			height: number;
			rateNum: number;
			rateDen: number;
			startTimecode: string;
			dropFrame?: boolean;
			audioSampleRate: number;
		},
	): Promise<Row> {
		return transaction(this.pool, async (db) => {
			await assertProjectAccess(db, userId, input.projectId, "edit");
			const row = requiredRow(
				await db.query(
					`INSERT INTO host_sequences(id,project_id,name,width,height,rate_num,rate_den,start_timecode,drop_frame,audio_sample_rate,stack_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
					[
						input.id ?? randomUUID(),
						input.projectId,
						input.name,
						input.width,
						input.height,
						input.rateNum,
						input.rateDen,
						input.startTimecode,
						input.dropFrame ?? false,
						input.audioSampleRate,
						randomUUID(),
					],
				),
			);
			await appendEvent(db, input.projectId, "sequence.created", { id: row.id });
			return row;
		});
	}

	async submit(input: Submission): Promise<Row> {
		if (!input.idempotencyKey || input.idempotencyKey.length > 200 || input.instructions.length > 32000)
			throw new HostError("invalid_request", "Invalid request size", 400);
		const hash = submissionHash(input);
		return transaction(this.pool, async (db) => {
			// Match legacy writes: global event ordering before job, sequence, or stack locks.
			await db.query("SELECT pg_advisory_xact_lock(1381191254)");
			await assertProjectAccess(db, input.requesterId, input.projectId, input.action);
			await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
				`submission:${input.requesterId}:${input.idempotencyKey}`,
			]);
			const existing = (
				await db.query("SELECT * FROM host_requests WHERE requester_id=$1 AND idempotency_key=$2", [
					input.requesterId,
					input.idempotencyKey,
				])
			).rows[0];
			if (existing) {
				if (existing.input_hash !== hash)
					throw new HostError("idempotency_conflict", "Request key already used with different input");
				return existing;
			}
			const seq = (
				await db.query("SELECT * FROM host_sequences WHERE id=$1 AND project_id=$2 FOR UPDATE", [
					input.sequenceId,
					input.projectId,
				])
			).rows[0];
			if (!seq) throw new HostError("not_found", "Sequence not found", 404);
			let originalVideoId = input.originalVideoId ?? null;
			let parentCommentId = input.parentCommentId ?? null;
			let originCommentId = input.originCommentId ?? null;
			let originRevisionId = input.originRevisionId ?? null;
			let expectedRevisionId = input.expectedRevisionId;
			if (input.followUpRequestId) {
				const previous = (
					await db.query("SELECT * FROM host_requests WHERE id=$1 AND sequence_id=$2 AND project_id=$3", [
						input.followUpRequestId,
						input.sequenceId,
						input.projectId,
					])
				).rows[0];
				if (!previous) throw new HostError("invalid_follow_up", "Follow-up belongs to another sequence", 400);
				for (const [supplied, inherited] of [
					[input.originalVideoId, previous.original_video_id],
					[input.parentCommentId, previous.parent_comment_id],
					[input.originCommentId, previous.origin_comment_id],
					[input.originRevisionId, previous.origin_revision_id],
				]) {
					if (supplied !== undefined && supplied !== inherited)
						throw new HostError(
							"invalid_follow_up",
							"Follow-up cannot move the original thread context",
							400,
						);
				}
				originalVideoId = previous.original_video_id === null ? null : String(previous.original_video_id);
				parentCommentId = previous.parent_comment_id === null ? null : String(previous.parent_comment_id);
				originCommentId = previous.origin_comment_id === null ? null : String(previous.origin_comment_id);
				originRevisionId = previous.origin_revision_id === null ? null : String(previous.origin_revision_id);
				const published = (
					await db.query("SELECT revision_id FROM host_publications WHERE request_id=$1", [previous.id])
				).rows[0];
				if (published) expectedRevisionId = String(published.revision_id);
			}
			if (originalVideoId) {
				const video = (
					await db.query("SELECT id FROM videos WHERE id=$1 AND project_id=$2", [
						originalVideoId,
						input.projectId,
					])
				).rows[0];
				if (!video) throw new HostError("invalid_thread", "Video is not in this project", 400);
			}
			if (originCommentId) {
				const comment = (
					await db.query("SELECT id,parent_id FROM comments WHERE id=$1 AND video_id=$2", [
						originCommentId,
						originalVideoId,
					])
				).rows[0];
				if (!comment)
					throw new HostError(
						"invalid_thread",
						"Origin comment and video must belong to the same thread",
						400,
					);
				const threadParent = String(comment.parent_id ?? comment.id);
				if (parentCommentId && parentCommentId !== threadParent)
					throw new HostError("invalid_thread", "Origin comment belongs to a different thread", 400);
				parentCommentId = threadParent;
			}
			if (parentCommentId) {
				const parent = (
					await db.query("SELECT id FROM comments WHERE id=$1 AND video_id=$2", [
						parentCommentId,
						originalVideoId,
					])
				).rows[0];
				if (!parent)
					throw new HostError("invalid_thread", "Comment and video must belong to the same thread", 400);
				originCommentId ??= parentCommentId;
			}
			if (originRevisionId) {
				const origin = (
					await db.query(
						"SELECT r.id,p.video_id FROM host_revisions r JOIN host_publications p ON p.revision_id=r.id WHERE r.id=$1 AND r.sequence_id=$2",
						[originRevisionId, input.sequenceId],
					)
				).rows[0];
				if (!origin || (originalVideoId && origin.video_id !== originalVideoId))
					throw new HostError(
						"invalid_origin_revision",
						"Origin revision must be published in this sequence and match its video",
						400,
					);
			}
			if (input.reviewAnchor) {
				if (
					!originalVideoId ||
					!originRevisionId ||
					originRevisionId !== expectedRevisionId ||
					parentCommentId ||
					originCommentId ||
					!["edit", "ask"].includes(input.action)
				)
					throw new HostError("invalid_review", "Choose a published video for this request.", 400);
				originCommentId = randomUUID();
				parentCommentId = originCommentId;
				const { seconds, end } = input.reviewAnchor;
				await db.query(
					"INSERT INTO comments(id,video_id,author_id,text,timestamp_seconds,resolved,created_at,updated_at,range_start,range_end) VALUES($1,$2,$3,$4,$5,false,$6,$6,$7,$8)",
					[
						originCommentId,
						originalVideoId,
						input.requesterId,
						input.instructions,
						seconds,
						Date.now(),
						end === null ? null : seconds,
						end,
					],
				);
			}
			const id = randomUUID();
			const row = requiredRow(
				await db.query(
					`INSERT INTO host_requests(id,project_id,sequence_id,requester_id,action,idempotency_key,input_hash,instructions,original_revision_id,target_revision_id,original_video_id,parent_comment_id,selected_range,follow_up_request_id,origin_comment_id,origin_revision_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15,$16) RETURNING *`,
					[
						id,
						input.projectId,
						input.sequenceId,
						input.requesterId,
						input.action,
						input.idempotencyKey,
						hash,
						input.instructions,
						expectedRevisionId,
						input.targetRevisionId ?? null,
						originalVideoId,
						parentCommentId,
						JSON.stringify(input.selectedRange ?? null),
						input.followUpRequestId ?? null,
						originCommentId,
						originRevisionId,
					],
				),
			);
			await db.query(
				"INSERT INTO host_jobs(id,request_id,sequence_id,kind,profile,revision_id) VALUES($1,$2,$3,$4,$5::jsonb,$6)",
				[
					randomUUID(),
					id,
					input.sequenceId,
					input.action,
					JSON.stringify(input.profile ?? {}),
					input.action === "export" ? (input.targetRevisionId ?? expectedRevisionId) : null,
				],
			);
			if (input.action === "ask" || input.action === "edit") {
				await this.reply(
					db,
					row,
					input.action === "ask"
						? "I've received your question. I'll review the project without making changes and keep you updated here."
						: "I've received your edit request. I'll review it and keep you updated here.",
					{},
				);
			}
			await appendEvent(db, input.projectId, "request.queued", { requestId: id });
			return row;
		});
	}

	async claim(workerId: string, leaseSeconds = 60): Promise<(Row & { lease: Lease }) | null> {
		if (!workerId || leaseSeconds < 5 || leaseSeconds > 3600) throw new Error("Invalid lease");
		return transaction(this.pool, async (db) => {
			// Match legacy writes: global event ordering before job, sequence, or stack locks.
			await db.query("SELECT pg_advisory_xact_lock(1381191254)");
			await db.query("SELECT pg_advisory_xact_lock(1381191252)");
			const job = (
				await db.query(`SELECT j.* FROM host_jobs j WHERE NOT j.cancel_requested
    AND ((j.state='queued' AND j.available_at <= clock_timestamp()) OR (j.state='running' AND j.lease_until <= clock_timestamp()))
    AND (j.kind NOT IN ('edit','restore') OR NOT EXISTS (
     SELECT 1 FROM host_jobs active WHERE active.sequence_id=j.sequence_id AND active.id<>j.id
      AND active.kind IN ('edit','restore') AND active.state='running'))
    ORDER BY CASE WHEN j.state='running' THEN 0 ELSE 1 END,j.created_at,j.id FOR UPDATE OF j SKIP LOCKED LIMIT 1`)
			).rows[0];
			if (!job) return null;
			const claimed = requiredRow(
				await db.query(
					`UPDATE host_jobs SET state='running',worker_id=$2,lease_until=clock_timestamp()+($3*interval '1 second'),fence=fence+1,attempt=attempt+1
    WHERE id=$1 RETURNING *`,
					[job.id, workerId, leaseSeconds],
				),
			);
			const request = requiredRow(
				await db.query("SELECT * FROM host_requests WHERE id=$1 FOR UPDATE", [job.request_id]),
			);
			let blocked: HostError | undefined;
			let latestRevisionId: unknown = null;
			try {
				await assertProjectAccess(
					db,
					String(request.requester_id),
					String(request.project_id),
					request.action as Action,
				);
				if (["edit", "restore"].includes(String(job.kind))) {
					const sequence = requiredRow(
						await db.query("SELECT head_revision_id FROM host_sequences WHERE id=$1 FOR UPDATE", [
							job.sequence_id,
						]),
					);
					latestRevisionId = sequence.head_revision_id;
					if (sequence.head_revision_id !== request.original_revision_id)
						blocked = new HostError(
							"stale_revision",
							"The cut changed. Clarify the target against the latest revision.",
						);
				}
			} catch (error) {
				if (error instanceof HostError) blocked = error;
				else throw error;
			}
			if (blocked) {
				const state = blocked.code === "stale_revision" ? "awaiting_clarification" : "failed";
				const result = {
					code: blocked.code,
					originalRevisionId: request.original_revision_id,
					latestRevisionId,
				};
				await this.reply(db, request, blocked.message, result);
				await db.query("UPDATE host_jobs SET state=$2,error=$3,lease_until=NULL WHERE id=$1", [
					job.id,
					state,
					blocked.message,
				]);
				await db.query(
					"UPDATE host_requests SET state=$2,result=$3::jsonb,updated_at=clock_timestamp() WHERE id=$1",
					[request.id, state, JSON.stringify(result)],
				);
				await appendEvent(db, String(request.project_id), `request.${state}`, {
					requestId: request.id,
					...result,
				});
				return null;
			}
			await db.query("UPDATE host_requests SET state='working',updated_at=clock_timestamp() WHERE id=$1", [
				job.request_id,
			]);
			await appendEvent(db, String(request.project_id), "request.working", {
				requestId: request.id,
				attempt: claimed.attempt,
			});
			return { ...claimed, request, lease: { id: String(job.id), workerId, fence: String(claimed.fence) } };
		});
	}

	private async fenced(db: Client, lease: Lease): Promise<{ job: Row; request: Row }> {
		const job = (
			await db.query(
				`SELECT * FROM host_jobs WHERE id=$1 AND worker_id=$2 AND fence=$3 AND state='running'
   AND lease_until > clock_timestamp() AND NOT cancel_requested FOR UPDATE`,
				[lease.id, lease.workerId, lease.fence],
			)
		).rows[0];
		if (!job) throw new HostError("lease_lost", "Job cancelled or lease expired");
		const request = requiredRow(
			await db.query("SELECT * FROM host_requests WHERE id=$1 FOR UPDATE", [job.request_id]),
		);
		return { job, request };
	}

	async heartbeat(lease: Lease, progress: number, leaseSeconds = 60): Promise<void> {
		if (!Number.isFinite(progress) || progress < 0 || progress > 1 || leaseSeconds < 5 || leaseSeconds > 3600)
			throw new Error("Invalid heartbeat");
		const result = await this.pool.query(
			`UPDATE host_jobs SET progress=$4,lease_until=clock_timestamp()+($5*interval '1 second')
   WHERE id=$1 AND worker_id=$2 AND fence=$3 AND state='running' AND NOT cancel_requested AND lease_until>clock_timestamp()`,
			[lease.id, lease.workerId, lease.fence, progress, leaseSeconds],
		);
		if (result.rowCount !== 1) throw new HostError("lease_lost", "Job cancelled or lease expired");
	}

	/** Must precede every external/tool operation; publication checks the same authorization again. */
	async authorizeTool(lease: Lease, mutation: boolean): Promise<Row> {
		return transaction(this.pool, async (db) => {
			const { job, request } = await this.fenced(db, lease);
			if (mutation && (job.kind === "ask" || job.kind === "export"))
				throw new HostError("read_only", "This request cannot edit or import", 403);
			await assertProjectAccess(
				db,
				String(request.requester_id),
				String(request.project_id),
				request.action as Action,
			);
			return request;
		});
	}

	async saveCandidate(
		lease: Lease,
		input: {
			id?: string;
			snapshot: unknown;
			operations: unknown;
			media: MediaReference[];
			result?: CandidateResult;
		},
	): Promise<Row> {
		return transaction(this.pool, async (db) => {
			const { job, request } = await this.fenced(db, lease);
			if (!["edit", "restore"].includes(String(job.kind)))
				throw new HostError("read_only", "Request cannot save an edit", 403);
			await assertProjectAccess(db, String(request.requester_id), String(request.project_id), "edit");
			const seq = requiredRow(
				await db.query("SELECT * FROM host_sequences WHERE id=$1 FOR UPDATE", [job.sequence_id]),
			);
			if (seq.head_revision_id !== request.original_revision_id)
				throw new HostError("stale_revision", "Clarify against the current revision");
			const prior = (await db.query("SELECT * FROM host_revisions WHERE request_id=$1", [request.id]))
				.rows[0];
			if (prior) {
				if (
					canonical(prior.snapshot) !== canonical(input.snapshot) ||
					canonical(prior.operations) !== canonical(input.operations)
				)
					throw new HostError("candidate_conflict", "Request already has a different immutable candidate");
				if (input.result !== undefined && canonical(request.result) !== canonical(input.result))
					throw new HostError("candidate_conflict", "Request already has different saved provenance");
				await db.query(
					"UPDATE host_requests SET state='rendering',updated_at=clock_timestamp() WHERE id=$1",
					[request.id],
				);
				return prior;
			}
			for (const media of input.media) {
				const source = (
					await db.query(
						"SELECT id FROM host_media WHERE id=$1 AND project_id=$2 AND sha256=$3 AND status='ready' AND kind='original' FOR SHARE",
						[media.id, request.project_id, media.sha256],
					)
				).rows[0];
				if (!source)
					throw new HostError("media_unavailable", "Original missing, changed or outside this project");
			}
			const row = requiredRow(
				await db.query(
					`INSERT INTO host_revisions(id,sequence_id,parent_id,author_id,request_id,snapshot,operations)
    VALUES($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb) RETURNING *`,
					[
						input.id ?? randomUUID(),
						job.sequence_id,
						request.original_revision_id,
						request.requester_id,
						request.id,
						JSON.stringify(input.snapshot),
						JSON.stringify(input.operations),
					],
				),
			);
			for (const media of input.media)
				await db.query(
					"INSERT INTO host_revision_media(revision_id,media_id,sha256) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
					[row.id, media.id, media.sha256],
				);
			await db.query("UPDATE host_jobs SET revision_id=$2 WHERE id=$1", [job.id, row.id]);
			await db.query(
				"UPDATE host_requests SET state='rendering',target_revision_id=$2,result=$3::jsonb,updated_at=clock_timestamp() WHERE id=$1",
				[request.id, row.id, JSON.stringify(input.result ?? null)],
			);
			await appendEvent(db, String(request.project_id), "request.rendering", {
				requestId: request.id,
				revisionId: row.id,
			});
			return row;
		});
	}

	async reusableArtifacts(lease: Lease): Promise<Row[]> {
		return transaction(this.pool, async (db) => {
			const { job, request } = await this.fenced(db, lease);
			await assertProjectAccess(
				db,
				String(request.requester_id),
				String(request.project_id),
				request.action as Action,
			);
			return (
				await db.query(
					"SELECT * FROM host_artifacts WHERE job_id=$1 AND revision_id=$2 ORDER BY created_at,id",
					[job.id, job.revision_id],
				)
			).rows;
		});
	}

	async getRequest(userId: string, requestId: string): Promise<Row> {
		return transaction(this.pool, async (db) => {
			const request = (await db.query("SELECT * FROM host_requests WHERE id=$1", [requestId])).rows[0];
			if (!request) throw new HostError("not_found", "Request not found", 404);
			await assertProjectAccess(db, userId, String(request.project_id), "read");
			const job = (
				await db.query(
					"SELECT id,state,kind,revision_id,progress,attempt,cancel_requested,error FROM host_jobs WHERE request_id=$1",
					[requestId],
				)
			).rows[0];
			const reply =
				(await db.query("SELECT * FROM host_replies WHERE request_id=$1", [requestId])).rows[0] ?? null;
			return { ...request, job, reply };
		});
	}

	async revisions(userId: string, sequenceId: string): Promise<Row[]> {
		return transaction(this.pool, async (db) => {
			const sequence = (await db.query("SELECT project_id FROM host_sequences WHERE id=$1", [sequenceId]))
				.rows[0];
			if (!sequence) throw new HostError("not_found", "Sequence not found", 404);
			await assertProjectAccess(db, userId, String(sequence.project_id), "read");
			return (
				await db.query(
					`SELECT r.*,p.video_id,p.artifact_id FROM host_revisions r
    JOIN host_publications p ON p.revision_id=r.id WHERE r.sequence_id=$1 ORDER BY r.created_at,r.id`,
					[sequenceId],
				)
			).rows;
		});
	}

	/** The renderer calls this only after validating and atomically moving an immutable file. */
	async recordArtifact(lease: Lease, input: ArtifactInput): Promise<Row> {
		if (input.validation.valid !== true)
			throw new HostError("invalid_artifact", "Artifact did not pass validation");
		return transaction(this.pool, async (db) => {
			const { job, request } = await this.fenced(db, lease);
			await assertProjectAccess(
				db,
				String(request.requester_id),
				String(request.project_id),
				request.action as Action,
			);
			if (job.revision_id !== input.revisionId)
				throw new HostError("revision_mismatch", "Artifact does not match the job revision");
			await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [input.localPath]);
			const existing = (
				await db.query(
					"SELECT revision_id,sha256,size_bytes FROM host_artifacts WHERE local_path=$1 LIMIT 1",
					[input.localPath],
				)
			).rows[0];
			if (
				existing &&
				(existing.revision_id !== input.revisionId ||
					existing.sha256 !== input.sha256 ||
					String(existing.size_bytes) !== String(input.sizeBytes))
			)
				throw new HostError("artifact_collision", "Immutable artifact path has different content");
			return requiredRow(
				await db.query(
					`INSERT INTO host_artifacts(id,job_id,revision_id,profile,local_path,sha256,size_bytes,validation)
    VALUES($1,$2,$3,$4::jsonb,$5,$6,$7,$8::jsonb) RETURNING *`,
					[
						input.id ?? randomUUID(),
						job.id,
						input.revisionId,
						JSON.stringify(input.profile),
						input.localPath,
						input.sha256,
						input.sizeBytes,
						JSON.stringify(input.validation),
					],
				),
			);
		});
	}

	private async reply(db: Client, request: Row, body: string, result: unknown): Promise<void> {
		// Submission or the locked request row serializes every reply mutation.
		const existing = (await db.query("SELECT * FROM host_replies WHERE request_id=$1", [request.id])).rows[0];
		let commentId = existing?.comment_id ? String(existing.comment_id) : null;
		const now = Date.now();
		if (existing) {
			await db.query("UPDATE host_replies SET body=$2,result=$3::jsonb WHERE request_id=$1", [
				request.id,
				body,
				JSON.stringify(result),
			]);
			if (commentId)
				await db.query("UPDATE comments SET text=$2,updated_at=$3 WHERE id=$1", [commentId, body, now]);
		} else {
			if (request.original_video_id) {
				commentId = randomUUID();
				await db.query(
					`INSERT INTO comments(id,video_id,parent_id,author_id,text,timestamp_seconds,resolved,created_at,updated_at)
    VALUES($1,$2,$3,'kinema-agent',$4,0,false,$5,$5)`,
					[commentId, request.original_video_id, request.parent_comment_id, body, now],
				);
			}
			await db.query(
				"INSERT INTO host_replies(request_id,comment_id,body,result) VALUES($1,$2,$3,$4::jsonb)",
				[request.id, commentId, body, JSON.stringify(result)],
			);
		}
		if (commentId) {
			await db.query(
				`INSERT INTO events(team_id,type,created_at,project_id,video_id,comment_id,actor_user_id,data)
    SELECT p.team_id,$1,$2,p.id,v.id,$3,'kinema-agent',
     jsonb_build_object('requestId',$4::text,'_videoKind',v.kind)
    FROM videos v JOIN projects p ON p.id=v.project_id WHERE v.id=$5 AND p.id=$6`,
				[
					existing ? "comment.updated" : "comment.created",
					now,
					commentId,
					request.id,
					request.original_video_id,
					request.project_id,
				],
			);
		}
	}

	async publish(
		lease: Lease,
		input: {
			artifactId: string;
			body: string;
			title: string;
			durationSeconds: number;
			sourceVideoIds: string[];
			result?: unknown;
		},
	): Promise<Row> {
		if (!Number.isFinite(input.durationSeconds) || input.durationSeconds <= 0)
			throw new HostError("invalid_duration", "Published duration must be positive", 400);
		return transaction(this.pool, async (db) => {
			// Match legacy writes: global event ordering before job, sequence, or stack locks.
			await db.query("SELECT pg_advisory_xact_lock(1381191254)");
			// A committed publication is returned on retry; it is never applied twice.
			const done = (
				await db.query(
					"SELECT p.* FROM host_publications p JOIN host_jobs j ON j.request_id=p.request_id WHERE j.id=$1",
					[lease.id],
				)
			).rows[0];
			if (done) return done;
			const { job, request } = await this.fenced(db, lease);
			if (!["edit", "restore"].includes(String(job.kind)))
				throw new HostError("read_only", "Only edits can publish", 403);
			await assertProjectAccess(db, String(request.requester_id), String(request.project_id), "edit");
			const seq = requiredRow(
				await db.query("SELECT * FROM host_sequences WHERE id=$1 FOR UPDATE", [job.sequence_id]),
			);
			if (seq.head_revision_id !== request.original_revision_id)
				throw new HostError("stale_revision", "Current revision changed; clarification required");
			const artifact = (
				await db.query(
					"SELECT * FROM host_artifacts WHERE id=$1 AND job_id=$2 AND revision_id=$3 AND validation->>'valid'='true'",
					[input.artifactId, job.id, job.revision_id],
				)
			).rows[0];
			if (!artifact) throw new HostError("invalid_artifact", "No validated artifact for this revision");
			const sources = (
				await db.query(
					`SELECT m.id,m.video_id,m.status,m.sha256,rm.sha256 AS saved_sha256 FROM host_revision_media rm JOIN host_media m ON m.id=rm.media_id
    WHERE rm.revision_id=$1 FOR SHARE OF m`,
					[job.revision_id],
				)
			).rows;
			if (sources.some((source) => source.status !== "ready" || source.sha256 !== source.saved_sha256))
				throw new HostError("media_unavailable", "Original changed before publication");
			await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,1))", [seq.stack_id]);
			const version = requiredRow(
				await db.query(
					"SELECT COALESCE(MAX(version_number),0)+1 AS next FROM videos WHERE version_stack_id=$1",
					[seq.stack_id],
				),
			).next;
			const videoId = randomUUID();
			await db.query(
				`INSERT INTO videos(id,project_id,kind,title,status,resolution_tier,version_stack_id,version_number,duration_seconds,width,height,frame_rate,uploaded_by_id,created_at,updated_at)
    VALUES($1,$2,'cut',$3,'ready','1080p',$4,$5,$6,$7,$8,$9,$10,$11,$11)`,
				[
					videoId,
					request.project_id,
					input.title,
					seq.stack_id,
					version,
					input.durationSeconds,
					seq.width,
					seq.height,
					Number(seq.rate_num) / Number(seq.rate_den),
					request.requester_id,
					Date.now(),
				],
			);
			await db.query(
				`INSERT INTO video_files(video_id,role,status,key,filename,content_type,size_bytes,sha256,updated_at)
    VALUES($1,'proxy','ready',$2,'preview.mp4','video/mp4',$3,$4,$5)`,
				[videoId, artifact.local_path, artifact.size_bytes, artifact.sha256, Date.now()],
			);
			for (const sourceId of new Set([
				...input.sourceVideoIds,
				...sources.filter((source) => source.video_id).map((source) => String(source.video_id)),
			])) {
				const source = (
					await db.query("SELECT id FROM videos WHERE id=$1 AND project_id=$2", [
						sourceId,
						request.project_id,
					])
				).rows[0];
				if (!source) throw new HostError("invalid_source", "Source video outside project", 403);
				await db.query("INSERT INTO video_links(cut_id,raw_id,created_at) VALUES($1,$2,$3)", [
					videoId,
					sourceId,
					Date.now(),
				]);
			}
			await db.query("UPDATE videos SET superseded_by_id=$2 WHERE version_stack_id=$1 AND id<>$2", [
				seq.stack_id,
				videoId,
			]);
			const advanced = await db.query(
				"UPDATE host_sequences SET head_revision_id=$2 WHERE id=$1 AND head_revision_id IS NOT DISTINCT FROM $3",
				[seq.id, job.revision_id, request.original_revision_id],
			);
			if (advanced.rowCount !== 1)
				throw new HostError("stale_revision", "Sequence changed before publication");
			const publication = requiredRow(
				await db.query(
					"INSERT INTO host_publications(revision_id,request_id,video_id,artifact_id) VALUES($1,$2,$3,$4) RETURNING *",
					[job.revision_id, request.id, videoId, artifact.id],
				),
			);
			const result = {
				revisionId: job.revision_id,
				videoId,
				previousRevisionId: request.original_revision_id,
				detail: input.result ?? request.result ?? null,
			};
			await this.reply(db, request, input.body, result);
			await db.query(
				"UPDATE host_requests SET state='published',result=$2::jsonb,updated_at=clock_timestamp() WHERE id=$1",
				[request.id, JSON.stringify(result)],
			);
			const finished = await db.query(
				"UPDATE host_jobs SET state='completed',progress=1,lease_until=NULL WHERE id=$1 AND lease_until>clock_timestamp()",
				[job.id],
			);
			if (finished.rowCount !== 1) throw new HostError("lease_lost", "Lease expired during publication");
			await appendEvent(db, String(request.project_id), "revision.published", {
				requestId: request.id,
				...result,
			});
			return publication;
		});
	}

	async finish(
		lease: Lease,
		state: "completed" | "awaiting_clarification" | "failed",
		body: string,
		result: unknown = {},
	): Promise<void> {
		await transaction(this.pool, async (db) => {
			// Match legacy writes: global event ordering before job, sequence, or stack locks.
			await db.query("SELECT pg_advisory_xact_lock(1381191254)");
			const { job, request } = await this.fenced(db, lease);
			if (state !== "failed")
				await assertProjectAccess(
					db,
					String(request.requester_id),
					String(request.project_id),
					request.action as Action,
				);
			if (state === "completed" && ["edit", "restore"].includes(String(job.kind)))
				throw new HostError("publication_required", "An edit must publish or request clarification");
			await this.reply(db, request, body, result);
			await db.query("UPDATE host_jobs SET state=$2,error=$3,lease_until=NULL WHERE id=$1", [
				job.id,
				state,
				state === "failed" ? body : null,
			]);
			await db.query(
				"UPDATE host_requests SET state=$2,result=$3::jsonb,updated_at=clock_timestamp() WHERE id=$1",
				[request.id, state, JSON.stringify(result)],
			);
			await appendEvent(db, String(request.project_id), `request.${state}`, {
				requestId: request.id,
				result,
			});
		});
	}

	async cancel(userId: string, requestId: string): Promise<void> {
		await transaction(this.pool, async (db) => {
			// Match legacy writes: global event ordering before job, sequence, or stack locks.
			await db.query("SELECT pg_advisory_xact_lock(1381191254)");
			const job = (await db.query("SELECT * FROM host_jobs WHERE request_id=$1 FOR UPDATE", [requestId]))
				.rows[0];
			const request = (await db.query("SELECT * FROM host_requests WHERE id=$1 FOR UPDATE", [requestId]))
				.rows[0];
			if (!job || !request) throw new HostError("not_found", "Request not found", 404);
			await assertProjectAccess(db, userId, String(request.project_id), request.action as Action);
			if (["completed", "cancelled", "failed", "awaiting_clarification"].includes(String(job.state))) return;
			await db.query(
				"UPDATE host_jobs SET state='cancelled',cancel_requested=true,fence=fence+1,lease_until=NULL WHERE id=$1",
				[job.id],
			);
			await db.query("UPDATE host_requests SET state='cancelled',updated_at=clock_timestamp() WHERE id=$1", [
				requestId,
			]);
			if (request.action === "ask" || request.action === "edit")
				await this.reply(db, request, "This request was cancelled.", { code: "cancelled" });
			await appendEvent(db, String(request.project_id), "request.cancelled", { requestId });
		});
	}

	async events(userId: string, projectId: string, after: string, limit = 200): Promise<Row[]> {
		if (!/^\d+$/.test(after)) throw new HostError("invalid_cursor", "Invalid event cursor", 400);
		return transaction(this.pool, async (db) => {
			await assertProjectAccess(db, userId, projectId, "read");
			return (
				await db.query("SELECT * FROM host_events WHERE project_id=$1 AND id>$2 ORDER BY id LIMIT $3", [
					projectId,
					after,
					Math.max(1, Math.min(1000, limit)),
				])
			).rows;
		});
	}
}
