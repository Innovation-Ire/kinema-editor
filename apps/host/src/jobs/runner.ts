import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import {
	type EditOperation,
	EditOperationSchema,
	type SequenceDocument,
	SequenceDocumentSchema,
} from "../../../../shared/editor/schema.ts";
import { applyEdits, validateSequence } from "../../../../shared/editor/sequence.ts";
import { appendAgentProgress, createActivityObserver, createJobActivityObserver } from "../agent/activity.ts";
import type { Row } from "../db/pool.ts";
import { type Action, HostError, type HostRepository, type Lease } from "../db/repository.ts";
import type { MediaService } from "../media/service.ts";
import type { createRenderService } from "../render/core-adapter.ts";
import type { Artifact } from "../render/service.ts";

export type JobContext = { userId: string; lease?: Lease };
export type AgentResult =
	| { kind: "answer" | "clarification"; text: string }
	| { kind: "candidate"; batch: EditOperation[]; selections: unknown[]; explanation: string };
export type RunnerOptions = {
	repository: HostRepository;
	media: MediaService<JobContext>;
	renderer: ReturnType<typeof createRenderService<JobContext>>;
	agent(request: Row, document: SequenceDocument, lease: Lease, signal: AbortSignal): Promise<AgentResult>;
	concurrency?: number;
};
export class JobRunner {
	private readonly controller = new AbortController();
	private workers: Promise<void>[] = [];
	private readonly workerId = randomUUID();
	constructor(private readonly options: RunnerOptions) {}
	start() {
		if (this.workers.length) throw new Error("Runner already started");
		for (let i = 0; i < (this.options.concurrency ?? 2); i++)
			this.workers.push(this.loop(`${this.workerId}:${i}`));
	}
	async stop() {
		this.controller.abort();
		await Promise.all(this.workers);
	}
	private async loop(id: string) {
		while (!this.controller.signal.aborted) {
			try {
				const job = await this.options.repository.claim(id);
				if (job) await this.execute(job as Row & { lease: Lease });
				else await delay(300, undefined, { signal: this.controller.signal });
			} catch (error) {
				if (this.controller.signal.aborted) break;
				console.error("Job worker failed", { name: error instanceof Error ? error.name : "Error" });
				await delay(1000, undefined, { signal: this.controller.signal }).catch(() => {});
			}
		}
	}
	async execute(job: Row & { lease: Lease }) {
		const repo = this.options.repository;
		const abort = new AbortController();
		const signal = AbortSignal.any([abort.signal, this.controller.signal]);
		let progress = 0;
		let heartbeating = false;
		const pulse = setInterval(() => {
			if (heartbeating) return;
			heartbeating = true;
			void repo
				.heartbeat(job.lease, progress)
				.catch(() => abort.abort())
				.finally(() => {
					heartbeating = false;
				});
		}, 1000);
		try {
			const request = job.request as Row;
			const activityRequest = {
				id: String(request.id),
				projectId: String(request.project_id),
				requesterId: String(request.requester_id),
				action: request.action as Action,
			};
			const observe = createJobActivityObserver(repo, job.lease, activityRequest, signal);
			const stageLabels: Record<string, string> = {
				"graphics.render": "Rendering graphics",
				ffmpeg: "Rendering and checking video",
				"media.resolve": "Loading project media",
				"timeline.insert": "Adding selected clips",
				"timeline.remove": "Removing clips",
				"timeline.gain": "Adjusting audio",
				"timeline.trim": "Trimming clips",
				"timeline.move": "Moving clips",
				"timeline.split": "Splitting clips",
				"timeline.graphics": "Updating graphics",
				"timeline.restore": "Restoring a revision",
			};
			const report = async (_status: string, tool: string) => {
				signal.throwIfAborted();
				if (!Object.hasOwn(stageLabels, tool)) return;
				const status = stageLabels[tool];
				if (status) await appendAgentProgress(repo.pool, job.lease, activityRequest, { status, tool });
			};
			const publish = createActivityObserver(signal, async (event) => {
				// Publication records its terminal event atomically and closes the lease.
				if (event.state === "success") return;
				await appendAgentProgress(repo.pool, job.lease, activityRequest, event);
			});
			const renderOptions = {
				signal,
				onProgress: (p: number) => {
					progress = p;
				},
				onStage: report,
			};
			const context: JobContext = { userId: String(request.requester_id), lease: job.lease };
			await repo.authorizeTool(job.lease, false);
			const seq = (await repo.pool.query("SELECT * FROM host_sequences WHERE id=$1", [job.sequence_id]))
				.rows[0];
			if (!seq) throw new HostError("not_found", "Sequence no longer exists", 404);
			const profile = (job.profile ?? {}) as Record<string, unknown>;
			const base = request.original_revision_id
				? (
						await repo.pool.query("SELECT snapshot FROM host_revisions WHERE id=$1 AND sequence_id=$2", [
							request.original_revision_id,
							seq.id,
						])
					).rows[0]?.snapshot
				: (profile.initialDocument ?? {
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
			const document = SequenceDocumentSchema.parse(base);
			if (job.kind === "export") {
				const revision = (
					await repo.pool.query("SELECT * FROM host_revisions WHERE id=$1 AND sequence_id=$2", [
						job.revision_id,
						seq.id,
					])
				).rows[0];
				if (!revision) throw new HostError("not_found", "Export revision not found", 404);
				const input = {
					projectId: String(request.project_id),
					revisionId: String(revision.id),
					document: SequenceDocumentSchema.parse(revision.snapshot),
				};
				if (profile.format === "portable" && profile.fullOriginalConsent !== true)
					throw new HostError(
						"consent_required",
						"Portable exports require explicit full-original consent",
						400,
					);
				let artifact: Artifact;
				if (profile.format === "mp4")
					artifact = await observe("ffmpeg", () =>
						this.options.renderer.render(context, input, renderOptions),
					);
				else
					artifact = await this.options.renderer.exportTimeline(context, input, {
						portable: profile.format === "portable",
						omitAudioGain: profile.omitAudioGain === true,
						signal,
					});
				const saved = await repo.recordArtifact(job.lease, {
					revisionId: input.revisionId,
					profile,
					localPath: artifact.path,
					sha256: artifact.fingerprint,
					sizeBytes: String(artifact.bytes),
					validation: { valid: true, ...artifact.validation },
				});
				await repo.finish(job.lease, "completed", "Export is ready.", {
					artifactId: saved.id,
					revisionId: revision.id,
				});
				return;
			}
			// Recovery resumes the immutable candidate rather than invoking the model a second time.
			let candidate = (
				await repo.pool.query("SELECT * FROM host_revisions WHERE request_id=$1", [request.id])
			).rows[0];
			const provenance = request.result as { explanation?: string; selections?: unknown[] } | null;
			let explanation = provenance?.explanation ?? "Restored the saved edit.";
			let selections: unknown[] = provenance?.selections ?? [];
			if (!candidate) {
				let operations: EditOperation[];
				if (job.kind === "restore") {
					const target = (
						await repo.pool.query("SELECT snapshot FROM host_revisions WHERE id=$1 AND sequence_id=$2", [
							request.target_revision_id,
							seq.id,
						])
					).rows[0];
					if (!target) throw new HostError("not_found", "Restore revision not found", 404);
					operations = [{ type: "restore", document: SequenceDocumentSchema.parse(target.snapshot) }];
				} else if (profile.operations !== undefined) {
					await repo.authorizeTool(job.lease, true);
					operations = z.array(EditOperationSchema).min(1).max(1000).parse(profile.operations);
					explanation = "Applied the requested edit.";
				} else {
					const outcome = await this.options.agent(
						{ ...request, firstCutMedia: profile.firstCutMedia },
						document,
						job.lease,
						signal,
					);
					if (outcome.kind !== "candidate") {
						await repo.finish(
							job.lease,
							outcome.kind === "clarification" ? "awaiting_clarification" : "completed",
							outcome.text,
						);
						return;
					}
					if (job.kind === "ask") throw new HostError("read_only", "Ask cannot produce an edit", 403);
					operations = outcome.batch;
					explanation = outcome.explanation;
					selections = outcome.selections;
				}
				for (const kind of new Set(operations.map((op) => op.type))) {
					const labels = {
						insert: "Adding clips",
						remove: "Removing clips",
						gain: "Adjusting audio",
						trim: "Trimming clips",
						move: "Moving clips",
						split: "Splitting clips",
						graphics: "Updating graphic layers",
						restore: "Restoring revision",
					};
					await report(labels[kind], `timeline.${kind}`);
				}
				const referenced = new Set(document.clips.map((c) => c.mediaId));
				for (const op of operations) {
					if (op.type === "insert") for (const clip of op.clips) referenced.add(clip.mediaId);
					if (op.type === "restore") for (const clip of op.document.clips) referenced.add(clip.mediaId);
				}
				const assets = await Promise.all(
					[...referenced].map((id) => this.options.media.resolve(context, String(request.project_id), id)),
				);
				const snapshot = applyEdits(
					document,
					operations,
					assets.map((m) => m.descriptor),
				);
				candidate = await repo.saveCandidate(job.lease, {
					snapshot,
					operations,
					result: { explanation, selections },
					media: [
						...new Map(
							snapshot.clips.map((c) => [c.mediaId, { id: c.mediaId, sha256: c.fingerprint }]),
						).values(),
					],
				});
			}
			const snapshot = SequenceDocumentSchema.parse(candidate.snapshot);
			await report("Loading media", "media.resolve");
			const media = await Promise.all(
				[...new Set(snapshot.clips.map((c) => c.mediaId))].map((id) =>
					this.options.media.resolve(context, String(request.project_id), id),
				),
			);
			validateSequence(
				snapshot,
				media.map((m) => m.descriptor),
			);
			const artifact = await observe("ffmpeg", () =>
				this.options.renderer.render(
					context,
					{ projectId: String(request.project_id), revisionId: String(candidate.id), document: snapshot },
					renderOptions,
				),
			);
			signal.throwIfAborted();
			const saved = await repo.recordArtifact(job.lease, {
				revisionId: String(candidate.id),
				profile: { format: "mp4" },
				localPath: artifact.path,
				sha256: artifact.fingerprint,
				sizeBytes: String(artifact.bytes),
				validation: { valid: true, ...artifact.validation },
			});
			const sources = (
				await repo.pool.query("SELECT video_id FROM host_media WHERE project_id=$1 AND id=ANY($2::text[])", [
					request.project_id,
					media.map((m) => m.id),
				])
			).rows.flatMap((r) => (r.video_id ? [String(r.video_id)] : []));
			const frames = Math.max(0, ...snapshot.clips.map((c) => c.timelineStart + c.duration));
			await publish("video.publish", () =>
				repo.publish(job.lease, {
					artifactId: String(saved.id),
					body: explanation,
					title: String(seq.name),
					durationSeconds: (frames * snapshot.frameRate.denominator) / snapshot.frameRate.numerator,
					sourceVideoIds: sources,
					result: { selections },
				}),
			);
		} catch (error) {
			if (signal.aborted) return;
			const message =
				error instanceof HostError
					? error.message
					: "The request could not finish. The previous cut is unchanged.";
			try {
				await repo.finish(
					job.lease,
					error instanceof HostError && error.code === "stale_revision" ? "awaiting_clarification" : "failed",
					message,
				);
			} catch (finishError) {
				if (!(finishError instanceof HostError && finishError.code === "lease_lost"))
					console.error("Job result persistence failed", { jobId: job.id });
			}
		} finally {
			clearInterval(pulse);
		}
	}
}
