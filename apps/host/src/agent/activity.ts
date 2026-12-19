import { randomUUID } from "node:crypto";
import { type Pool, transaction } from "../db/pool.ts";
import {
	type Action,
	appendEvent,
	assertProjectAccess,
	HostError,
	type HostRepository,
	type Lease,
} from "../db/repository.ts";
import type { AgentPorts, AgentRequest } from "./loop.ts";

export const ACTIVITY_LABELS = {
	"model.turn": "Preparing a response",
	"media.search": "Searching project footage",
	"media.inspect": "Inspecting footage",
	"timeline.frame": "Inspecting a timeline frame",
	"media.import": "Preparing selected footage",
	"music.search": "Finding CC0 music candidates",
	"music.import": "Importing selected CC0 music",
	"timeline.validate": "Validating the proposed edit",
	ffmpeg: "Rendering and checking video",
	"video.publish": "Publishing the reviewable cut",
} as const;
export type ActivityRequest = Pick<AgentRequest, "id" | "projectId" | "requesterId"> & { action: Action };
export type ActivityTool = keyof typeof ACTIVITY_LABELS;
export type ToolActivity = {
	callId: string;
	state: "running" | "success" | "error" | "cancelled";
	tool: ActivityTool;
	label: (typeof ACTIVITY_LABELS)[ActivityTool];
	status: (typeof ACTIVITY_LABELS)[ActivityTool];
};
export type ObserveActivity = <T>(tool: ActivityTool, operation: () => Promise<T>) => Promise<T>;

/** Only host-authored labels cross this boundary; arguments, results and errors stay private. */
export function createActivityObserver(
	signal: AbortSignal,
	report: (event: ToolActivity) => Promise<void>,
): ObserveActivity {
	return async (tool, operation) => {
		signal.throwIfAborted();
		const entry = { callId: randomUUID(), tool, label: ACTIVITY_LABELS[tool], status: ACTIVITY_LABELS[tool] };
		await report({ ...entry, state: "running" });
		let result: Awaited<ReturnType<typeof operation>>;
		try {
			signal.throwIfAborted();
			result = await operation();
			signal.throwIfAborted();
		} catch (error) {
			try {
				await report({ ...entry, state: signal.aborted ? "cancelled" : "error" });
			} catch {
				// Revocation or a lost lease must not replace the operation's original failure.
			}
			throw error;
		}
		await report({ ...entry, state: "success" });
		return result;
	};
}

export function observePorts<Batch>(ports: AgentPorts<Batch>, observe: ObserveActivity): AgentPorts<Batch> {
	const frame = ports.frame;
	const musicSearch = ports.musicSearch;
	const musicImport = ports.musicImport;
	return {
		...ports,
		search: (...args) => observe("media.search", () => ports.search(...args)),
		inspect: (...args) => observe("media.inspect", () => ports.inspect(...args)),
		materialize: (...args) => observe("media.import", () => ports.materialize(...args)),
		validateBatch: (...args) => observe("timeline.validate", () => ports.validateBatch(...args)),
		frame: frame && ((...args) => observe("timeline.frame", () => frame(...args))),
		musicSearch: musicSearch && ((...args) => observe("music.search", () => musicSearch(...args))),
		musicImport: musicImport && ((...args) => observe("music.import", () => musicImport(...args))),
	};
}

/** Serialize with cancellation/retry and recheck project access before appending durable activity. */
export async function appendAgentProgress(
	pool: Pool,
	lease: Lease,
	request: ActivityRequest,
	progress: ToolActivity | { status: string; tool?: string },
): Promise<void> {
	await transaction(pool, async (db) => {
		const job = (
			await db.query(
				`SELECT request_id FROM host_jobs WHERE id=$1 AND worker_id=$2 AND fence=$3
				 AND state='running' AND NOT cancel_requested AND lease_until>clock_timestamp() FOR UPDATE`,
				[lease.id, lease.workerId, lease.fence],
			)
		).rows[0];
		if (!job || job.request_id !== request.id)
			throw new HostError("lease_lost", "Job cancelled or lease expired");
		const current = (await db.query("SELECT * FROM host_requests WHERE id=$1 FOR UPDATE", [request.id]))
			.rows[0];
		if (
			!current ||
			current.project_id !== request.projectId ||
			current.requester_id !== request.requesterId ||
			current.action !== request.action
		)
			throw new HostError("request_changed", "Request identity changed", 403);
		await assertProjectAccess(db, request.requesterId, request.projectId, request.action);
		await appendEvent(db, request.projectId, "request.progress", {
			...progress,
			requestId: request.id,
			jobId: lease.id,
			fence: lease.fence,
		});
	});
}

/** Wrap authorized runner operations without exposing their inputs or outputs. */
export function createJobActivityObserver(
	repository: Pick<HostRepository, "pool">,
	lease: Lease,
	request: ActivityRequest,
	signal: AbortSignal,
): ObserveActivity {
	return createActivityObserver(signal, (event) =>
		appendAgentProgress(repository.pool, lease, request, event),
	);
}
