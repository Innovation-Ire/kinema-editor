import { createHash, randomUUID } from "node:crypto";
import type { Hono } from "hono";
import { z } from "zod";
import { preflightExport } from "../../../shared/editor/export.ts";
import {
	type EditOperation,
	EditOperationSchema,
	type SequenceDocument,
	SequenceDocumentSchema,
} from "../../../shared/editor/schema.ts";
import { applyEdits, validateSequence } from "../../../shared/editor/sequence.ts";
import { rangeDuration } from "../../../shared/editor/time.ts";
import {
	authorizeEditorOperation,
	EditorCreateSequenceSchema,
	EditorRequestSchema,
	EditorSourceChoiceSchema,
	editorOperationById,
} from "../../../shared/operations/editor.ts";
import { publicActivity } from "./agent/public-activity.ts";
import { type Queryable, type Row, transaction } from "./db/pool.ts";
import {
	appendEvent,
	assertProjectAccess,
	HostError,
	type HostRepository,
	type Submission,
} from "./db/repository.ts";
import type { MediaRecord } from "./media/contracts.ts";
import type { AuthenticatedSession } from "./security/sessions.ts";
import { type SequenceImportSnapshot, snapshotSequenceImport } from "./sequence-import.ts";

type Env = { Variables: { session: AuthenticatedSession; peer: string } };
type ModelStatus = {
	status: "disconnected" | "connected" | "expired" | "limited";
	model: string | null;
	reasoning: string | null;
	verifiedAt: string | null;
	backgroundAuthorized: boolean;
	message: string | null;
};
export type EditorRouteServices = {
	repository: HostRepository;
	media: {
		resolve(
			context: { userId: string },
			projectId: string,
			mediaId: string,
			fingerprint?: string,
		): Promise<MediaRecord>;
	};
	artifactUrl(id: string): string;
	modelStatus(userId: string): Promise<ModelStatus>;
};
const id = z.string().min(1).max(200);
const format = z.enum(["mp4", "otio", "portable"]);
const exportInput = z.object({ revisionId: id, format });
// Keep annotation-only discussion and revision-required frontend behavior.
const requestInput = EditorRequestSchema.extend({
	text: z.string().trim().max(32000),
	expectedRevisionId: id,
	idempotencyKey: id,
});
const object = (value: unknown): Row =>
	value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Row) : {};
const iso = (value: unknown) => (value instanceof Date ? value.toISOString() : String(value));
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const durationFrames = (doc: SequenceDocument) =>
	Math.max(0, ...doc.clips.map((c) => c.timelineStart + c.duration));
function blank(seq: Row): SequenceDocument {
	return SequenceDocumentSchema.parse({
		version: 1,
		width: Number(seq.width),
		height: Number(seq.height),
		frameRate: { numerator: Number(seq.rate_num), denominator: Number(seq.rate_den) },
		sampleRate: Number(seq.audio_sample_rate),
		startTimecode: String(seq.start_timecode),
		dropFrame: Boolean(seq.drop_frame),
		tracks: [
			{ id: "picture", kind: "video", role: "picture" },
			{ id: "dialogue", kind: "audio", role: "linked" },
			{ id: "music", kind: "audio", role: "independent" },
		],
		clips: [],
	});
}
async function sequence(
	db: Queryable,
	userId: string,
	sequenceId: string,
	action: "read" | "edit" | "export" = "read",
) {
	const seq = (await db.query("SELECT * FROM host_sequences WHERE id=$1", [sequenceId])).rows[0];
	if (!seq) throw new HostError("not_found", "Sequence not found", 404);
	await assertProjectAccess(db, userId, String(seq.project_id), action);
	return seq;
}
async function revision(db: Queryable, sequenceId: string, revisionId: string) {
	const row = (
		await db.query("SELECT * FROM host_revisions WHERE sequence_id=$1 AND id=$2", [sequenceId, revisionId])
	).rows[0];
	if (!row) throw new HostError("not_found", "Revision not found in this sequence", 404);
	return row;
}
export function revisionDTO(row: Row, seq: Row, artifactUrl: (id: string) => string) {
	const doc = SequenceDocumentSchema.parse(row.snapshot);
	return {
		id: String(row.id),
		name: row.parent_id ? `Cut ${String(row.id).slice(0, 8)}` : "Initial cut",
		parentId: row.parent_id ?? null,
		createdAt: iso(row.created_at),
		durationFrames: durationFrames(doc),
		frameRate: doc.frameRate,
		width: doc.width,
		height: doc.height,
		videoId: row.video_id ?? null,
		previewUrl: row.artifact_id ? artifactUrl(String(row.artifact_id)) : null,
		summary: String(seq.name),
	};
}
export function jobDTO(row: Row, artifactUrl: (id: string) => string) {
	const state =
		row.request_state === "rendering"
			? "rendering"
			: row.state === "running"
				? "working"
				: row.state === "completed"
					? "published"
					: String(row.state);
	return {
		id: String(row.id),
		requestId: String(row.request_id),
		revisionId: String(row.revision_id ?? row.original_revision_id ?? ""),
		state,
		progress: Number(row.progress),
		message: row.error ? String(row.error) : null,
		canCancel: ["queued", "running"].includes(String(row.state)) && !row.cancel_requested,
		canRetry: ["failed", "cancelled"].includes(String(row.state)),
		...(row.artifact_id ? { artifactUrl: artifactUrl(String(row.artifact_id)) } : {}),
		...(row.target_revision_id ? { resultRevisionId: String(row.target_revision_id) } : {}),
	};
}
function checkedEdits(document: SequenceDocument, operations: EditOperation[], assets: MediaRecord[]) {
	try {
		return applyEdits(document, operations, [
			...new Map(assets.map((asset) => [asset.id, asset.descriptor])).values(),
		]);
	} catch {
		throw new HostError(
			"invalid_edit",
			"The requested edit has invalid timing, links, tracks or source ranges.",
			400,
		);
	}
}

export function sourceOperations(
	doc: SequenceDocument,
	ranges: NonNullable<z.infer<typeof EditorSourceChoiceSchema>["sourceRanges"]>,
	assets: MediaRecord[],
): EditOperation[] {
	let cursor = durationFrames(doc);
	const clips: SequenceDocument["clips"] = [];
	for (const selected of ranges) {
		const asset = assets.find((a) => a.id === selected.mediaId);
		if (!asset || selected.sourceOutFrame > asset.descriptor.durationFrames)
			throw new HostError("invalid_source", "Selected source range is unavailable", 400);
		const duration = rangeDuration(
			selected.sourceInFrame,
			selected.sourceOutFrame,
			asset.descriptor.frameRate,
			doc.frameRate,
		);
		const group = randomUUID();
		for (const kind of ["video", "audio"] as const) {
			const stream = asset.probe.streams.find((s) => s.kind === kind);
			if (!stream) continue;
			clips.push({
				id: randomUUID(),
				mediaId: asset.id,
				fingerprint: asset.fingerprint,
				streamIndex: stream.index,
				sourceIn: selected.sourceInFrame,
				sourceOut: selected.sourceOutFrame,
				timelineStart: cursor,
				duration,
				trackId: kind === "video" ? "picture" : "dialogue",
				linkedGroupId: asset.descriptor.hasVideo && asset.descriptor.hasAudio ? group : null,
				gainDb: 0,
			});
		}
		cursor += duration;
	}
	return [{ type: "insert", clips, mode: "preserve" }];
}

/** Register after auth/CSRF middleware, before legacy handlers with the same paths. */
export function registerEditorRoutes(app: Hono<Env>, services: EditorRouteServices): void {
	const { repository: repo } = services;
	const access = (userId: string, seqId: string, action: "read" | "edit" | "export" = "read") =>
		transaction(repo.pool, (db) => sequence(db, userId, seqId, action));
	const assetsFor = (userId: string, projectId: string, doc: SequenceDocument) =>
		Promise.all(
			[...new Map(doc.clips.map((c) => [c.mediaId, c])).values()].map((c) =>
				services.media.resolve({ userId }, projectId, c.mediaId, c.fingerprint),
			),
		);
	const jobFor = async (requestId: string) => {
		const row = (
			await repo.pool.query(
				"SELECT j.*,r.state AS request_state,r.original_revision_id,r.target_revision_id,(SELECT a.id FROM host_artifacts a WHERE a.job_id=j.id ORDER BY a.created_at DESC LIMIT 1) AS artifact_id FROM host_jobs j JOIN host_requests r ON r.id=j.request_id WHERE r.id=$1",
				[requestId],
			)
		).rows[0];
		if (!row) throw new HostError("not_found", "Job not found", 404);
		return jobDTO(row, services.artifactUrl);
	};
	const preflight = async (userId: string, seq: Row, input: z.infer<typeof exportInput>) => {
		const rev = await revision(repo.pool, String(seq.id), input.revisionId);
		const doc = SequenceDocumentSchema.parse(rev.snapshot);
		const assets: MediaRecord[] = [];
		const blockers: string[] = [];
		for (const clip of [...new Map(doc.clips.map((c) => [c.mediaId, c])).values()]) {
			try {
				assets.push(
					await services.media.resolve({ userId }, String(seq.project_id), clip.mediaId, clip.fingerprint),
				);
			} catch {
				blockers.push(`Original unavailable or changed: ${clip.mediaId}`);
			}
		}
		const result = preflightExport(
			doc,
			assets.map((a) => a.descriptor),
			assets.map((a) => ({
				mediaId: a.id,
				fingerprint: a.fingerprint,
				status: "verified" as const,
				sizeBytes: a.size,
				downloadAllowed: true,
			})),
			{ name: String(seq.name), portable: input.format === "portable" },
		);
		if (input.format === "mp4") {
			try {
				validateSequence(
					doc,
					assets.map((a) => a.descriptor),
				);
			} catch {
				blockers.push("Sequence cannot be rendered with the available originals.");
			}
		} else blockers.push(...result.issues.filter((i) => i.blocking).map((i) => i.message));
		if (!doc.clips.length) blockers.push("The sequence has no media.");
		const warnings =
			input.format === "mp4"
				? []
				: result.issues
						.filter((i) => !i.blocking)
						.map((i) => ({ id: i.code, message: i.message, requiresAcceptance: true }));
		const payload = {
			revisionId: input.revisionId,
			format: input.format,
			totalBytes: result.totalBytes,
			blockers,
			warnings,
			compatibility:
				input.format === "mp4"
					? []
					: [
							"One-way OTIO handoff. Relink originals when exporting without media.",
							...(doc.graphics?.length
								? ["Graphics are stored as Kinema metadata. Use MP4 for visible overlays."]
								: []),
						],
		};
		return { id: hash({ userId, projectId: seq.project_id, ...payload, snapshot: doc }), ...payload };
	};
	app.get("/api/editor/projects/:id/review", async (c) => {
		const userId = c.get("session").userId;
		const projectId = id.parse(c.req.param("id"));
		const videoId = id.parse(c.req.query("video"));
		const row = await transaction(repo.pool, async (db) => {
			await assertProjectAccess(db, userId, projectId, "read");
			return (
				await db.query(
					`SELECT s.id AS sequence_id,r.id AS revision_id,r.snapshot,h.video_id AS current_video_id,
 (SELECT q.id FROM host_requests q WHERE q.sequence_id=s.id AND (q.id=p.request_id OR q.original_video_id=p.video_id OR (q.original_revision_id=p.revision_id AND q.action IN ('edit','ask'))) AND q.requester_id=$3 ORDER BY q.created_at DESC LIMIT 1) AS request_id
 FROM host_publications p JOIN host_revisions r ON r.id=p.revision_id JOIN host_sequences s ON s.id=r.sequence_id
 JOIN host_publications h ON h.revision_id=s.head_revision_id
 WHERE s.project_id=$1 AND p.video_id=$2`,
					[projectId, videoId, userId],
				)
			).rows[0];
		});
		if (!row) return c.json(null);
		const doc = SequenceDocumentSchema.parse(row.snapshot);
		return c.json({
			sequenceId: row.sequence_id,
			revisionId: row.revision_id,
			currentVideoId: row.current_video_id,
			durationFrames: durationFrames(doc),
			frameRate: doc.frameRate,
			job: row.request_id ? await jobFor(String(row.request_id)) : null,
			model: await services.modelStatus(userId),
		});
	});
	app.get("/api/editor/sequences/:id", async (c) => {
		const userId = c.get("session").userId;
		const seq = await access(userId, c.req.param("id"));
		const revisions = (
			await repo.pool.query(
				"SELECT r.*,p.video_id,p.artifact_id FROM host_revisions r LEFT JOIN host_publications p ON p.revision_id=r.id WHERE r.sequence_id=$1 ORDER BY r.created_at,r.id",
				[seq.id],
			)
		).rows;
		const requests = (
			await repo.pool.query(
				"SELECT r.*,u.name AS author,q.body AS reply_body,q.created_at AS reply_created_at,j.profile,j.id AS job_id FROM host_requests r JOIN users u ON u.id=r.requester_id LEFT JOIN host_replies q ON q.request_id=r.id JOIN host_jobs j ON j.request_id=r.id WHERE r.sequence_id=$1 ORDER BY r.created_at,r.id",
				[seq.id],
			)
		).rows;
		const discussions = (
			await repo.pool.query(
				"SELECT d.*,u.name AS author FROM host_discussion d JOIN users u ON u.id=d.author_id WHERE d.sequence_id=$1 ORDER BY d.created_at,d.id",
				[seq.id],
			)
		).rows;
		const jobs = (
			await repo.pool.query(
				"SELECT j.*,r.state AS request_state,r.original_revision_id,r.target_revision_id,(SELECT a.id FROM host_artifacts a WHERE a.job_id=j.id ORDER BY a.created_at DESC LIMIT 1) AS artifact_id FROM host_jobs j JOIN host_requests r ON r.id=j.request_id WHERE j.sequence_id=$1 ORDER BY j.created_at,j.id",
				[seq.id],
			)
		).rows;
		const messages = discussions.map((d) => ({
			id: String(d.id),
			author: String(d.author),
			agent: false,
			text: String(d.body),
			createdAt: iso(d.created_at),
			action: "discussion",
			revisionId: String(d.revision_id ?? ""),
		}));
		const requestMessages = requests.flatMap((r) => {
			const origin =
				r.original_video_id && r.parent_comment_id
					? {
							videoId: String(r.original_video_id),
							parentId: String(r.parent_comment_id),
							commentId: String(r.origin_comment_id ?? r.parent_comment_id),
							revisionId: String(r.origin_revision_id ?? r.original_revision_id),
						}
					: undefined;
			const base = {
				action: r.action === "ask" ? "ask" : "edit",
				revisionId: String(r.original_revision_id ?? ""),
				requestId: String(r.id),
				jobId: String(r.job_id),
				...(r.target_revision_id ? { resultRevisionId: String(r.target_revision_id) } : {}),
				...(origin ? { origin } : {}),
				...(r.selected_range ? { range: r.selected_range } : {}),
			};
			return [
				{
					...base,
					id: String(r.id),
					author: String(r.author),
					agent: false,
					text: String(r.instructions),
					createdAt: iso(r.created_at),
				},
				...(r.reply_body
					? [
							{
								...base,
								id: `reply:${r.id}`,
								author: "Kinema Agent",
								agent: true,
								text: String(r.reply_body),
								createdAt: iso(r.reply_created_at),
							},
						]
					: []),
			];
		});
		const drive = (
			await repo.pool.query(
				"SELECT * FROM host_drive_connections WHERE project_id=$1 ORDER BY created_at DESC LIMIT 1",
				[seq.project_id],
			)
		).rows[0];
		const limits = object(drive?.limits);
		const cache = (
			await repo.pool.query(
				"SELECT COALESCE(SUM(size_bytes),0) AS bytes FROM host_media WHERE project_id=$1 AND kind='original'",
				[seq.project_id],
			)
		).rows[0];
		const commentRows = (
			await repo.pool.query(
				"SELECT c.*,u.name AS author_name,u.email AS author_email,j.id AS agent_job_id FROM comments c JOIN users u ON u.id=c.author_id LEFT JOIN host_replies q ON q.comment_id=c.id LEFT JOIN host_jobs j ON j.request_id=q.request_id WHERE c.video_id IN (SELECT p.video_id FROM host_publications p JOIN host_revisions r ON r.id=p.revision_id WHERE r.sequence_id=$1) ORDER BY c.created_at,c.id",
				[seq.id],
			)
		).rows;
		const comments = commentRows.map((row) => ({
			id: String(row.id),
			videoId: String(row.video_id),
			...(row.agent_job_id ? { agentJobId: String(row.agent_job_id) } : {}),
			parentId: row.parent_id ?? null,
			author: {
				id: String(row.author_id),
				name: String(row.author_name),
				email: String(row.author_email),
				avatarUrl: null,
				via: row.author_id === "kinema-agent" ? { keyId: "kinema-agent", keyName: "Kinema Agent" } : null,
			},
			text: String(row.text),
			timestampSeconds: Number(row.timestamp_seconds),
			timecode: String(row.timestamp_seconds),
			range: row.range_start == null ? null : { start: Number(row.range_start), end: Number(row.range_end) },
			annotation: row.annotation ?? null,
			resolved: Boolean(row.resolved),
			createdAt: Number(row.created_at),
			updatedAt: Number(row.updated_at),
			editedAt: row.edited_at == null ? null : Number(row.edited_at),
			etag: hash([row.id, row.updated_at]),
			mentions: [],
			attachments: [],
		}));
		return c.json({
			id: String(seq.id),
			projectId: String(seq.project_id),
			name: String(seq.name),
			currentRevisionId: seq.head_revision_id ?? revisions.at(-1)?.id ?? "",
			revisions: revisions.map((r) => revisionDTO(r, seq, services.artifactUrl)),
			messages: [...messages, ...requestMessages].sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
			jobs: jobs.map((j) => jobDTO(j, services.artifactUrl)),
			comments,
			model: await services.modelStatus(userId),
			drive: {
				status:
					!drive || drive.state === "disconnected"
						? "disconnected"
						: drive.state === "active"
							? "connected"
							: drive.state === "paused"
								? "paused"
								: "expired",
				folderId: drive?.root_folder_id ?? null,
				folderName: null,
				includeDescendants: Boolean(drive?.include_descendants),
				autonomousSourcing: Boolean(drive?.autonomous_sourcing),
				lastScanAt: drive?.last_complete_scan_at ? iso(drive.last_complete_scan_at) : null,
				cacheBytes: Number(cache?.bytes ?? 0),
				maxDownloadBytes: Number(limits.maxDownloadBytes ?? 1073741824),
				maxCacheBytes: Number(limits.maxCacheBytes ?? 10737418240),
				scope: String(limits.scope ?? ""),
			},
		});
	});
	app.get("/api/editor/sequences/:id/timeline", async (c) => {
		const seq = await access(c.get("session").userId, c.req.param("id"));
		const revisionId = id.parse(c.req.query("revision") ?? seq.head_revision_id);
		const saved = await revision(repo.pool, String(seq.id), revisionId);
		return c.json({ revisionId, document: SequenceDocumentSchema.parse(saved.snapshot) });
	});
	app.get("/api/editor/sequences/:id/revisions", async (c) => {
		const seq = await access(c.get("session").userId, c.req.param("id"));
		return c.json({
			revisions: (await repo.revisions(c.get("session").userId, String(seq.id))).map((r) =>
				revisionDTO(r, seq, services.artifactUrl),
			),
		});
	});
	app.get("/api/editor/jobs/:id/activity", async (c) => {
		const job = (
			await repo.pool.query(
				"SELECT request_id,sequence_id,created_at,state,fence FROM host_jobs WHERE id=$1",
				[id.parse(c.req.param("id"))],
			)
		).rows[0];
		if (!job) throw new HostError("not_found", "Job not found", 404);
		return transaction(repo.pool, async (db) => {
			const seq = await sequence(db, c.get("session").userId, String(job.sequence_id));
			// State, fence, and events must describe the same committed snapshot.
			const snapshot = (
				await db.query(
					`SELECT j.created_at,j.state,j.fence,(
 SELECT COALESCE(jsonb_agg(e ORDER BY e.id::bigint),'[]'::jsonb) FROM (
  SELECT id::text AS id,created_at,type,data->>'tool' AS tool,data->>'callId' AS call_id,
   data->>'state' AS activity_state,data->>'fence' AS fence FROM host_events
  WHERE project_id=$3 AND data->>'requestId'=j.request_id ORDER BY host_events.id DESC LIMIT 200
 ) e) AS events FROM host_jobs j JOIN host_requests r ON r.id=j.request_id
 WHERE j.id=$1 AND j.sequence_id=$2 AND r.project_id=$3`,
					[c.req.param("id"), seq.id, seq.project_id],
				)
			).rows[0];
			if (!snapshot) throw new HostError("not_found", "Job not found", 404);
			return c.json({
				startedAt: iso(snapshot.created_at),
				events: publicActivity(snapshot.events as Row[], snapshot),
			});
		});
	});
	app.get("/api/editor/jobs/:id", async (c) => {
		const row = (
			await repo.pool.query("SELECT request_id,sequence_id FROM host_jobs WHERE id=$1", [c.req.param("id")])
		).rows[0];
		if (!row) throw new HostError("not_found", "Job not found", 404);
		await access(c.get("session").userId, String(row.sequence_id));
		return c.json(await jobFor(String(row.request_id)));
	});
	app.get("/api/editor/sequences/:id/jobs", async (c) => {
		const seq = await access(c.get("session").userId, c.req.param("id"));
		const rows = (
			await repo.pool.query(
				"SELECT j.*,r.state AS request_state,r.original_revision_id,r.target_revision_id,(SELECT a.id FROM host_artifacts a WHERE a.job_id=j.id ORDER BY a.created_at DESC LIMIT 1) AS artifact_id FROM host_jobs j JOIN host_requests r ON r.id=j.request_id WHERE j.sequence_id=$1 ORDER BY j.created_at,j.id",
				[seq.id],
			)
		).rows;
		return c.json({ jobs: rows.map((row) => jobDTO(row, services.artifactUrl)) });
	});
	app.post("/api/editor/jobs/:id/cancel", async (c) => {
		const job = (await repo.pool.query("SELECT request_id FROM host_jobs WHERE id=$1", [c.req.param("id")]))
			.rows[0];
		if (!job) throw new HostError("not_found", "Job not found", 404);
		await repo.cancel(c.get("session").userId, String(job.request_id));
		return c.json({ ok: true });
	});

	app.post("/api/editor/sequences/:id/compare", async (c) => {
		const input = z.object({ fromRevisionId: id, toRevisionId: id }).parse(await c.req.json());
		const seq = await access(c.get("session").userId, c.req.param("id"));
		const from = SequenceDocumentSchema.parse(
			(await revision(repo.pool, String(seq.id), input.fromRevisionId)).snapshot,
		);
		const to = SequenceDocumentSchema.parse(
			(await revision(repo.pool, String(seq.id), input.toRevisionId)).snapshot,
		);
		const changes: string[] = [];
		if (hash(from.graphics ?? []) !== hash(to.graphics ?? [])) changes.push("Changed graphic layers.");
		for (const clip of from.clips) {
			const next = to.clips.find((c) => c.id === clip.id);
			if (!next) changes.push(`Removed occurrence ${clip.id}`);
			else if (hash(clip) !== hash(next))
				changes.push(
					`Changed occurrence ${clip.id}: source ${next.sourceIn}–${next.sourceOut}, timeline frame ${next.timelineStart}, gain ${next.gainDb} dB`,
				);
		}
		for (const clip of to.clips)
			if (!from.clips.some((c) => c.id === clip.id))
				changes.push(`Added occurrence ${clip.id} at frame ${clip.timelineStart}`);
		return c.json({ ...input, changes: changes.length ? changes : ["No clip changes."] });
	});
	app.post("/api/editor/sequences/:id/restore", async (c) => {
		const input = z
			.object({ revisionId: id, expectedRevisionId: id, idempotencyKey: id })
			.parse(await c.req.json());
		const userId = c.get("session").userId;
		const seq = await access(userId, c.req.param("id"), "edit");
		await revision(repo.pool, String(seq.id), input.revisionId);
		await revision(repo.pool, String(seq.id), input.expectedRevisionId);
		const req = await repo.submit({
			projectId: String(seq.project_id),
			sequenceId: String(seq.id),
			requesterId: userId,
			action: "restore",
			instructions: "Restore saved revision",
			idempotencyKey: input.idempotencyKey,
			expectedRevisionId: input.expectedRevisionId,
			targetRevisionId: input.revisionId,
		});
		return c.json(await jobFor(String(req.id)), 202);
	});
	app.post("/api/editor/sequences/:id/exports/preflight", async (c) => {
		const input = exportInput.parse(await c.req.json());
		const userId = c.get("session").userId;
		return c.json(await preflight(userId, await access(userId, c.req.param("id"), "export"), input));
	});
	app.post("/api/editor/sequences/:id/exports", async (c) => {
		const input = exportInput
			.extend({
				preflightId: id,
				fullOriginalConsent: z.boolean(),
				acceptedWarnings: z.array(id).max(100),
				idempotencyKey: id,
			})
			.parse(await c.req.json());
		const userId = c.get("session").userId;
		const seq = await access(userId, c.req.param("id"), "export");
		const checked = await preflight(userId, seq, input);
		if (
			checked.id !== input.preflightId ||
			checked.blockers.length ||
			checked.warnings.some((w) => !input.acceptedWarnings.includes(w.id)) ||
			(input.format === "portable" && !input.fullOriginalConsent)
		)
			throw new HostError(
				"preflight_required",
				"Recheck export availability and accept required warnings and original-file consent.",
			);
		const req = await repo.submit({
			projectId: String(seq.project_id),
			sequenceId: String(seq.id),
			requesterId: userId,
			action: "export",
			instructions: `Export ${input.format}`,
			expectedRevisionId: input.revisionId,
			targetRevisionId: input.revisionId,
			idempotencyKey: input.idempotencyKey,
			profile: input,
		});
		return c.json(await jobFor(String(req.id)), 202);
	});
	app.post("/api/editor/jobs/:id/retry", async (c) => {
		const input = z.object({ idempotencyKey: id }).parse(await c.req.json());
		const userId = c.get("session").userId;
		const job = (await repo.pool.query("SELECT * FROM host_jobs WHERE id=$1", [c.req.param("id")])).rows[0];
		if (!job) throw new HostError("not_found", "Job not found", 404);
		const previous = await repo.getRequest(userId, String(job.request_id));
		if (!["failed", "cancelled"].includes(String(job.state)))
			throw new HostError("not_retryable", "Only failed or cancelled jobs can be retried.");
		const req = await repo.submit({
			projectId: String(previous.project_id),
			sequenceId: String(previous.sequence_id),
			requesterId: userId,
			action: previous.action as Submission["action"],
			instructions: String(previous.instructions),
			expectedRevisionId: previous.original_revision_id ? String(previous.original_revision_id) : null,
			targetRevisionId: previous.target_revision_id ? String(previous.target_revision_id) : undefined,
			originalVideoId: previous.original_video_id ? String(previous.original_video_id) : undefined,
			parentCommentId: previous.parent_comment_id ? String(previous.parent_comment_id) : undefined,
			selectedRange: previous.selected_range,
			followUpRequestId: String(previous.id),
			profile: job.profile,
			idempotencyKey: input.idempotencyKey,
		});
		return c.json(await jobFor(String(req.id)), 202);
	});
	app.post("/api/editor/projects/:id/sequences", async (c) => {
		const input = EditorCreateSequenceSchema.parse(await c.req.json());
		const userId = c.get("session").userId;
		const projectId = c.req.param("id");
		const createOperation = editorOperationById("editor.create_sequence");
		if (!createOperation) throw new Error("Missing editor creation contract");
		await transaction(repo.pool, (db) =>
			authorizeEditorOperation(
				createOperation,
				{ params: { id: projectId }, body: input },
				{
					async assertOwner() {
						if (
							!(await db.query("SELECT user_id FROM host_owner WHERE user_id=$1 FOR SHARE", [userId])).rows
								.length
						)
							throw new HostError("forbidden", "Only the host owner can create a sequence", 403);
					},
					async resolveProject() {
						return projectId;
					},
					async assertProjectAccess(project, permission) {
						await assertProjectAccess(db, userId, project, permission);
					},
				},
			),
		);
		let assets: MediaRecord[] = [];
		let doc = blank({
			width: 1920,
			height: 1080,
			rate_num: 24,
			rate_den: 1,
			audio_sample_rate: 48000,
			start_timecode: "00:00:00:00",
			drop_frame: false,
		});
		let operations: EditOperation[];
		let snapshot: SequenceDocument;
		let selections: SequenceImportSnapshot["selections"] = [];
		if (input.brief) {
			const status = await services.modelStatus(userId);
			if (status.status !== "connected" || !status.verifiedAt || !status.backgroundAuthorized)
				throw new HostError(
					"model_unavailable",
					"Connect and verify ChatGPT and enable background processing.",
				);
			operations = [];
			snapshot = doc;
		} else if (input.sourceRanges) {
			assets = await Promise.all(
				[...new Set(input.sourceRanges.map((s) => s.mediaId))].map((mediaId) =>
					services.media.resolve({ userId }, projectId, mediaId),
				),
			);
			const first = assets[0];
			if (!first) throw new HostError("invalid_source", "No source selected", 400);
			const video = first.probe.streams.find((s) => s.kind === "video");
			doc = blank({
				width: video?.width ?? 1920,
				height: video?.height ?? 1080,
				rate_num: first.descriptor.frameRate.numerator,
				rate_den: first.descriptor.frameRate.denominator,
				audio_sample_rate: 48000,
				start_timecode: "00:00:00:00",
				drop_frame: false,
			});
			operations = sourceOperations(doc, input.sourceRanges, assets);
			snapshot = checkedEdits(doc, operations, assets);
		} else {
			const imported = await snapshotSequenceImport(
				repo.pool,
				async (user, project, mediaId) => {
					const asset = await services.media.resolve({ userId: user }, project, mediaId);
					assets.push(asset);
					return asset;
				},
				{
					userId,
					projectId,
					document: doc,
					idPrefix: hash([userId, input.idempotencyKey]),
					source: input.selectIds
						? { selectIds: input.selectIds }
						: { stringoutId: input.stringoutId as string },
					mode: "preserve",
				},
			);
			operations = imported.operations;
			snapshot = imported.document;
			selections = imported.selections;
		}
		const result = await transaction(repo.pool, async (db) => {
			await assertProjectAccess(db, userId, projectId, "edit");
			if (
				!(await db.query("SELECT user_id FROM host_owner WHERE user_id=$1 FOR SHARE", [userId])).rows.length
			)
				throw new HostError("forbidden", "Only the host owner can create a sequence", 403);
			await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
				`submission:${userId}:${input.idempotencyKey}`,
			]);
			const existing = (
				await db.query("SELECT * FROM host_requests WHERE requester_id=$1 AND idempotency_key=$2", [
					userId,
					input.idempotencyKey,
				])
			).rows[0];
			if (existing) {
				if (existing.input_hash !== hash({ projectId, input }))
					throw new HostError("idempotency_conflict", "Request key already used");
				return { id: String(existing.sequence_id), ...(input.brief && { requestId: String(existing.id) }) };
			}
			const seqId = randomUUID(),
				requestId = randomUUID(),
				revisionId = randomUUID(),
				jobId = randomUUID();
			await db.query(
				"INSERT INTO host_sequences(id,project_id,name,width,height,rate_num,rate_den,start_timecode,drop_frame,audio_sample_rate,stack_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,false,$9,$10)",
				[
					seqId,
					projectId,
					input.name,
					doc.width,
					doc.height,
					doc.frameRate.numerator,
					doc.frameRate.denominator,
					doc.startTimecode,
					doc.sampleRate,
					randomUUID(),
				],
			);
			if (input.brief) {
				const sources = await db.query(
					"SELECT id FROM host_media WHERE project_id=$1 AND kind='original' AND status='ready' ORDER BY id LIMIT 81",
					[projectId],
				);
				if (!sources.rows.length || sources.rows.length > 80)
					throw new HostError("source_limit", "A first cut requires 1 to 80 ready local sources.", 400);
				await db.query(
					"INSERT INTO host_requests(id,project_id,sequence_id,requester_id,action,idempotency_key,input_hash,instructions) VALUES($1,$2,$3,$4,'edit',$5,$6,$7)",
					[
						requestId,
						projectId,
						seqId,
						userId,
						input.idempotencyKey,
						hash({ projectId, input }),
						input.brief,
					],
				);
				await db.query(
					"INSERT INTO host_jobs(id,request_id,sequence_id,kind,profile) VALUES($1,$2,$3,'edit',$4::jsonb)",
					[jobId, requestId, seqId, JSON.stringify({ firstCutMedia: sources.rows.map((r) => String(r.id)) })],
				);
				await appendEvent(db, projectId, "sequence.created", { id: seqId, requestId });
				await appendEvent(db, projectId, "request.queued", { requestId });
				return { id: seqId, requestId };
			}
			await db.query(
				"INSERT INTO host_requests(id,project_id,sequence_id,requester_id,action,idempotency_key,input_hash,instructions,state) VALUES($1,$2,$3,$4,'edit',$5,$6,'Initialize sequence from selected sources','rendering')",
				[requestId, projectId, seqId, userId, input.idempotencyKey, hash({ projectId, input })],
			);
			await db.query(
				"INSERT INTO host_revisions(id,sequence_id,author_id,request_id,snapshot,operations) VALUES($1,$2,$3,$4,$5::jsonb,$6::jsonb)",
				[revisionId, seqId, userId, requestId, JSON.stringify(snapshot), JSON.stringify(operations)],
			);
			for (const asset of assets) {
				const verified = (
					await db.query(
						"SELECT id FROM host_media WHERE id=$1 AND project_id=$2 AND sha256=$3 AND status='ready' AND kind='original' FOR SHARE",
						[asset.id, projectId, asset.fingerprint],
					)
				).rows[0];
				if (!verified)
					throw new HostError("media_unavailable", "An original changed before sequence creation.");
				await db.query("INSERT INTO host_revision_media(revision_id,media_id,sha256) VALUES($1,$2,$3)", [
					revisionId,
					asset.id,
					asset.fingerprint,
				]);
			}
			await db.query("UPDATE host_requests SET target_revision_id=$2 WHERE id=$1", [requestId, revisionId]);
			await db.query(
				"INSERT INTO host_jobs(id,request_id,sequence_id,kind,profile,revision_id) VALUES($1,$2,$3,'edit',$4::jsonb,$5)",
				[jobId, requestId, seqId, JSON.stringify({ operations, selections }), revisionId],
			);
			await appendEvent(db, projectId, "sequence.created", { id: seqId, revisionId, requestId });
			return { id: seqId };
		});
		if (result.requestId) return c.json({ id: result.id, job: await jobFor(result.requestId) }, 201);
		return c.json(result, 201);
	});
	const explicit = async (
		userId: string,
		seqId: string,
		input: {
			expectedRevisionId: string;
			idempotencyKey: string;
			operations?: EditOperation[];
			sourceRanges?: NonNullable<z.infer<typeof EditorSourceChoiceSchema>["sourceRanges"]>;
			selectIds?: string[];
			stringoutId?: string;
		},
	) => {
		const seq = await access(userId, seqId, "edit");
		const saved = await revision(repo.pool, seqId, input.expectedRevisionId);
		const doc = SequenceDocumentSchema.parse(saved.snapshot);
		let operations = input.operations;
		let selections: SequenceImportSnapshot["selections"] = [];
		const assets = await assetsFor(userId, String(seq.project_id), doc);
		if (input.sourceRanges) {
			const added = await Promise.all(
				[...new Set(input.sourceRanges.map((s) => s.mediaId))].map((mediaId) =>
					services.media.resolve({ userId }, String(seq.project_id), mediaId),
				),
			);
			assets.push(...added);
			operations = sourceOperations(doc, input.sourceRanges, added);
			// Stable operation identities make network retries use the same submission hash.
			for (const op of operations)
				if (op.type === "insert")
					op.clips.forEach((clip, index) => {
						clip.id = hash([input.idempotencyKey, index]);
						if (clip.linkedGroupId)
							clip.linkedGroupId = hash([input.idempotencyKey, clip.timelineStart, clip.mediaId]);
					});
		}
		if (input.selectIds || input.stringoutId) {
			const imported = await snapshotSequenceImport(
				repo.pool,
				(user, project, mediaId) => services.media.resolve({ userId: user }, project, mediaId),
				{
					userId,
					projectId: String(seq.project_id),
					document: doc,
					idPrefix: hash([userId, input.idempotencyKey]),
					source: input.selectIds
						? { selectIds: input.selectIds }
						: { stringoutId: input.stringoutId as string },
					mode: "preserve",
				},
			);
			operations = imported.operations;
			selections = imported.selections;
		}
		if (!operations) throw new HostError("invalid_request", "No operations supplied", 400);
		for (const op of operations) {
			const clips = op.type === "insert" ? op.clips : op.type === "restore" ? op.document.clips : [];
			for (const clip of clips)
				if (!assets.some((a) => a.id === clip.mediaId))
					assets.push(
						await services.media.resolve({ userId }, String(seq.project_id), clip.mediaId, clip.fingerprint),
					);
		}
		checkedEdits(doc, operations, assets);
		const req = await repo.submit({
			projectId: String(seq.project_id),
			sequenceId: seqId,
			requesterId: userId,
			action: "edit",
			instructions: input.sourceRanges ? "Append selected source ranges" : "Apply explicit edit operations",
			expectedRevisionId: input.expectedRevisionId,
			idempotencyKey: input.idempotencyKey,
			profile: { operations, ...(selections.length ? { selections } : {}) },
		});
		return jobFor(String(req.id));
	};
	app.post("/api/editor/sequences/:id/edits", async (c) =>
		c.json(
			await explicit(
				c.get("session").userId,
				c.req.param("id"),
				z
					.object({
						expectedRevisionId: id,
						idempotencyKey: id,
						operations: z.array(EditOperationSchema).min(1).max(1000),
					})
					.parse(await c.req.json()),
			),
			202,
		),
	);
	app.post("/api/editor/sequences/:id/sources", async (c) =>
		c.json(
			await explicit(
				c.get("session").userId,
				c.req.param("id"),
				EditorSourceChoiceSchema.extend({ expectedRevisionId: id, idempotencyKey: id })
					.refine(
						(v) => [v.sourceRanges, v.selectIds, v.stringoutId].filter(Boolean).length === 1,
						"Choose exactly one source",
					)
					.parse(await c.req.json()),
			),
			202,
		),
	);
	app.post("/api/editor/sequences/:id/requests", async (c) => {
		const input = requestInput.parse(await c.req.json());
		if (!input.text && (input.action !== "discussion" || !input.annotation))
			throw new HostError("invalid_request", "Write a message or attach a discussion drawing.", 400);
		const userId = c.get("session").userId;
		const seq = await access(userId, c.req.param("id"));
		const saved = await revision(repo.pool, String(seq.id), input.expectedRevisionId);
		const doc = SequenceDocumentSchema.parse(saved.snapshot);
		if (
			input.annotation &&
			(input.annotationFrame === undefined || input.annotationFrame >= durationFrames(doc))
		)
			throw new HostError("invalid_annotation", "Drawing frame is outside this revision.", 400);
		if (input.range && input.range.endFrame > durationFrames(doc))
			throw new HostError("invalid_range", "Selected range exceeds this revision", 400);
		if (
			input.reviewVideoId &&
			(input.origin ||
				input.followUpRequestId ||
				input.action === "discussion" ||
				!input.range ||
				input.text.length > 10000)
		) {
			throw new HostError(
				"invalid_review",
				"Choose a time and write a review request of up to 10,000 characters.",
				400,
			);
		}
		if (input.origin) {
			const originRevision = await revision(repo.pool, String(seq.id), input.origin.revisionId);
			const origin = (
				await repo.pool.query(
					"SELECT c.id FROM comments c JOIN host_publications p ON p.video_id=c.video_id WHERE c.id=$1 AND c.video_id=$2 AND p.revision_id=$3 AND (c.id=$4 OR c.parent_id=$4)",
					[input.origin.commentId, input.origin.videoId, originRevision.id, input.origin.parentId],
				)
			).rows[0];
			if (!origin)
				throw new HostError("invalid_thread", "Original comment does not match this sequence revision", 400);
		}
		if (input.action === "discussion") {
			const result = await transaction(repo.pool, async (db) => {
				await assertProjectAccess(db, userId, String(seq.project_id), "read");
				const row = (
					await db.query(
						"INSERT INTO host_discussion(id,sequence_id,author_id,revision_id,body,idempotency_key) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(author_id,idempotency_key) DO UPDATE SET id=host_discussion.id RETURNING *",
						[
							randomUUID(),
							seq.id,
							userId,
							input.expectedRevisionId,
							input.text || "Drawing on frame",
							input.idempotencyKey,
						],
					)
				).rows[0];
				if (
					!row ||
					row.body !== (input.text || "Drawing on frame") ||
					row.sequence_id !== seq.id ||
					row.revision_id !== input.expectedRevisionId
				)
					throw new HostError("idempotency_conflict", "Discussion key already used");
				const publication = (
					await db.query("SELECT video_id FROM host_publications WHERE revision_id=$1", [
						input.expectedRevisionId,
					])
				).rows[0];
				const videoId = input.origin?.videoId ?? publication?.video_id;
				if (input.annotation && !videoId)
					throw new HostError("preview_required", "Wait for this cut to publish before posting a drawing.");
				if (videoId) {
					const seconds =
						((input.annotationFrame ?? input.range?.startFrame ?? 0) * doc.frameRate.denominator) /
						doc.frameRate.numerator;
					const prior = (await db.query("SELECT * FROM comments WHERE id=$1", [row.id])).rows[0];
					if (
						prior &&
						(prior.video_id !== videoId ||
							prior.parent_id !== (input.origin?.parentId ?? null) ||
							hash(prior.annotation ?? null) !== hash(input.annotation ?? null) ||
							Number(prior.timestamp_seconds) !== seconds)
					)
						throw new HostError("idempotency_conflict", "Discussion context changed under the same key.");
					await db.query(
						"INSERT INTO comments(id,video_id,parent_id,author_id,text,timestamp_seconds,resolved,created_at,updated_at,range_start,range_end,annotation) VALUES($1,$2,$3,$4,$5,$6,false,$7,$7,$8,$9,$10::jsonb) ON CONFLICT(id) DO NOTHING",
						[
							row.id,
							videoId,
							input.origin?.parentId ?? null,
							userId,
							input.text,
							seconds,
							Date.now(),
							input.range
								? (input.range.startFrame * doc.frameRate.denominator) / doc.frameRate.numerator
								: null,
							input.range
								? (input.range.endFrame * doc.frameRate.denominator) / doc.frameRate.numerator
								: null,
							JSON.stringify(input.annotation ?? null),
						],
					);
				}
				await appendEvent(db, String(seq.project_id), "discussion.created", { id: row.id });
				return { id: row.id };
			});
			return c.json(result, 201);
		}
		const status = await services.modelStatus(userId);
		if (status.status !== "connected" || !status.verifiedAt)
			throw new HostError("model_unavailable", "Connect and verify the model before invoking it.");
		const req = await repo.submit({
			projectId: String(seq.project_id),
			sequenceId: String(seq.id),
			requesterId: userId,
			action: input.action,
			instructions: input.text,
			expectedRevisionId: input.expectedRevisionId,
			idempotencyKey: input.idempotencyKey,
			selectedRange: input.range,
			profile: { annotation: input.annotation, annotationFrame: input.annotationFrame, origin: input.origin },
			originalVideoId: input.origin?.videoId ?? input.reviewVideoId,
			reviewAnchor:
				input.reviewVideoId && input.range
					? {
							seconds: (input.range.startFrame * doc.frameRate.denominator) / doc.frameRate.numerator,
							end:
								input.range.endFrame > input.range.startFrame + 1
									? (input.range.endFrame * doc.frameRate.denominator) / doc.frameRate.numerator
									: null,
						}
					: undefined,
			parentCommentId: input.origin?.parentId,
			originCommentId: input.origin?.commentId,
			originRevisionId:
				input.origin?.revisionId ?? (input.reviewVideoId ? input.expectedRevisionId : undefined),
			followUpRequestId: input.followUpRequestId,
		});
		return c.json(await jobFor(String(req.id)), 202);
	});
}
