import { z } from "zod";
import {
	type EditOperation,
	EditOperationSchema,
	type SequenceDocument,
} from "../../../../shared/editor/schema.ts";
import { applyEdits } from "../../../../shared/editor/sequence.ts";
import { PostgresDownloadSink } from "../connectors/download.ts";
import type { AgentModel } from "../connectors/model.ts";
import type { ConnectionService } from "../connectors/service.ts";
import type { Row } from "../db/pool.ts";
import { appendEvent, HostError, type HostRepository, type Lease } from "../db/repository.ts";
import type { MediaRecord } from "../media/contracts.ts";
import type { MediaService } from "../media/service.ts";
import { type AgentOutcome, type AgentPorts, type AgentRequest, type Evidence, runAgent } from "./loop.ts";

export type AgentContext = { userId: string; lease?: Lease };
export type AgentServiceOptions = {
	repository: HostRepository;
	media: MediaService<AgentContext>;
	model: AgentModel;
	connections: ConnectionService;
	/** Private directory included in media.options.importRoots; never a user-supplied path. */
	driveStagingDirectory: string;
	dailyModelTokens?: number;
};
/** Attach .run to the durable runner; it never publishes or writes agent replies itself. */
export function createAgentService(options: AgentServiceOptions) {
	return {
		run: async (
			row: Row,
			document: SequenceDocument,
			lease: Lease,
			signal: AbortSignal,
		): Promise<AgentOutcome<EditOperation[]>> => {
			if (row.action !== "ask" && row.action !== "edit")
				throw new HostError("invalid_action", "Agent requires an explicit question or edit", 400);
			const request: AgentRequest = {
				id: String(row.id),
				projectId: String(row.project_id),
				requesterId: String(row.requester_id),
				action: row.action,
				brief: String(row.instructions),
				expectedRevisionId: String(row.original_revision_id ?? ""),
				context: JSON.stringify({
					document,
					selectedRange: row.selected_range ?? null,
					editOperationSchema: z.toJSONSchema(EditOperationSchema),
				}),
			};
			const context: AgentContext = { userId: request.requesterId, lease };
			const records = new Map<string, MediaRecord>();
			const aliases = new Map<string, string>();
			const usage = { remainingBytes: Number.MAX_SAFE_INTEGER };
			const authorize = async (mutation: boolean) => {
				signal.throwIfAborted();
				const current = await options.repository.authorizeTool(lease, mutation);
				if (
					current.id !== row.id ||
					current.project_id !== row.project_id ||
					current.requester_id !== row.requester_id ||
					current.action !== row.action
				)
					throw new HostError("request_changed", "Request identity changed", 403);
				await options.connections.assertBackground();
				signal.throwIfAborted();
			};
			const resolve = async (assetId: string): Promise<MediaRecord> => {
				await authorize(false);
				const cachedId = aliases.get(assetId);
				if (cachedId)
					return options.media.resolve(
						context,
						request.projectId,
						cachedId,
						records.get(assetId)?.fingerprint,
					);
				const remote = await options.connections.repository.remoteAsset(request.projectId, assetId);
				if (!remote) {
					const record = await options.media.resolve(context, request.projectId, assetId);
					records.set(assetId, record);
					return record;
				}
				if (request.action === "ask")
					throw new HostError("read_only", "Ask only inspects already indexed local footage", 403);
				await authorize(true);
				if (
					!remote.grant.autonomousSourcing ||
					!remote.grant.limits.liveGate ||
					remote.grant.state !== "active"
				)
					throw new HostError(
						"drive_gate",
						"Drive sourcing requires consent and successful existing/new-child live checks",
						409,
					);
				const connector = options.connections.connector(request.requesterId, remote.grant);
				try {
					const metadata = await connector.authorizedFile(remote.entry.fileId, signal);
					if (metadata.version !== remote.entry.version)
						throw new HostError("drive_changed", "Source changed; refresh the catalogue");
					let mediaId = remote.mediaId;
					if (!mediaId) {
						usage.remainingBytes = Math.min(usage.remainingBytes, remote.grant.limits.maxDownloadBytes);
						const transfer = {
							remainingBytes: usage.remainingBytes,
							maxFileBytes: remote.grant.limits.maxDownloadBytes,
							chunkBytes: 4 * 1024 ** 2,
							reserve: (bytes: number) =>
								options.connections.repository.reserveDownload(
									request.id,
									bytes,
									remote.grant.limits.maxDownloadBytes,
								),
						};
						const sink = new PostgresDownloadSink({
							pool: options.repository.pool,
							media: options.media,
							context,
							directory: options.driveStagingDirectory,
							contentType: metadata.mimeType,
							maxCacheBytes: remote.grant.limits.maxCacheBytes,
							authorize: async () => {
								await authorize(true);
								await options.connections.repository.authorizeDrive(request.requesterId, remote.grant, true);
							},
						});
						try {
							const imported = await connector.download(
								remote.entry.fileId,
								remote.entry.version,
								sink,
								transfer,
								signal,
							);
							mediaId = imported.mediaId;
						} finally {
							usage.remainingBytes = transfer.remainingBytes;
						}
					}
					const record = await options.media.resolve(context, request.projectId, mediaId);
					aliases.set(assetId, mediaId);
					records.set(assetId, record);
					return record;
				} finally {
					options.connections.release(remote.grant, connector);
				}
			};
			const ports: AgentPorts<EditOperation[]> = {
				authorize: async (_request, operation) =>
					authorize(operation === "import" || operation === "propose"),
				reserveUsage: async (_request, maximum) => {
					await authorize(false);
					return options.connections.repository.reserveUsage(
						request.id,
						request.requesterId,
						request.projectId,
						maximum,
						options.dailyModelTokens ?? 1_000_000,
					);
				},
				status: async (_request, status) => {
					await authorize(false);
					await appendEvent(options.repository.pool, request.projectId, "request.progress", {
						requestId: request.id,
						status,
					});
				},
				search: async (_request, query, _signal, cursor) => {
					await authorize(false);
					if (request.action === "edit" && !cursor) {
						const grant = await options.connections.repository.getDrive(request.projectId);
						if (grant?.state === "active" && grant.autonomousSourcing && grant.limits.liveGate)
							await options.connections.scan(request.requesterId, grant, signal);
					}
					return options.connections.repository.candidates(
						request.projectId,
						request.action === "edit",
						query,
						cursor,
					);
				},
				inspect: async (_request, assetId) => {
					const record = await resolve(assetId);
					const descriptor = record.descriptor;
					const rate = descriptor.frameRate.numerator / descriptor.frameRate.denominator;
					const evidence: Evidence = {
						assetId,
						fingerprint: record.fingerprint,
						startFrame: 0,
						endFrame: descriptor.durationFrames,
						stills: [],
						transcript: [],
					};
					if (descriptor.hasVideo) {
						const frames = [
							...new Set(
								Array.from({ length: 6 }, (_, i) =>
									Math.min(descriptor.durationFrames - 1, Math.floor((i * descriptor.durationFrames) / 6)),
								),
							),
						];
						for (const frame of frames) {
							await authorize(false);
							const image = await options.media.thumbnail(
								context,
								request.projectId,
								record.id,
								frame / rate,
								640,
								signal,
							);
							if (
								!image.ok ||
								image.headers.get("content-type") !== "image/jpeg" ||
								Number(image.headers.get("content-length")) > 1_500_000
							) {
								await image.body?.cancel();
								throw new Error("Invalid or oversized source still");
							}
							const bytes = await image.arrayBuffer();
							if (bytes.byteLength > 1_500_000) throw new Error("Source still exceeds inspection budget");
							evidence.stills.push({
								frame,
								mime: "image/jpeg",
								base64: Buffer.from(bytes).toString("base64"),
							});
						}
					}
					const transcript = await options.media.transcript(
						context,
						request.projectId,
						record.id,
						0,
						descriptor.durationFrames / rate,
					);
					evidence.transcript = transcript.cues
						.slice(0, 500)
						.map((cue) => ({
							startFrame: Math.max(0, Math.floor(cue.start * rate)),
							endFrame: Math.min(descriptor.durationFrames, Math.ceil(cue.end * rate)),
							text: cue.text.slice(0, 4000),
						}))
						.filter((cue) => cue.endFrame > cue.startFrame);
					return evidence;
				},
				materialize: async (_request, selected) => {
					await authorize(true);
					const record = await resolve(selected.assetId);
					if (record.fingerprint !== selected.fingerprint)
						throw new HostError("changed_media", "Selected footage changed");
					return { assetId: selected.assetId, fingerprint: record.fingerprint };
				},
				validateBatch: async (_request, value) => {
					await authorize(true);
					const proposed = z.array(EditOperationSchema).min(1).max(100).parse(value);
					if (proposed.some((operation) => operation.type === "restore"))
						throw new HostError("invalid_operation", "Use the owner's explicit restore control", 400);
					const batch = proposed.map((operation) =>
						operation.type === "insert"
							? {
									...operation,
									clips: operation.clips.map((clip) => ({
										...clip,
										mediaId: aliases.get(clip.mediaId) ?? clip.mediaId,
									})),
								}
							: operation,
					);
					const descriptors = new Map<string, MediaRecord>();
					for (const clip of document.clips)
						if (!descriptors.has(clip.mediaId))
							descriptors.set(
								clip.mediaId,
								await options.media.resolve(context, request.projectId, clip.mediaId, clip.fingerprint),
							);
					for (const operation of batch)
						if (operation.type === "insert")
							for (const clip of operation.clips)
								if (!descriptors.has(clip.mediaId))
									descriptors.set(
										clip.mediaId,
										await options.media.resolve(context, request.projectId, clip.mediaId, clip.fingerprint),
									);
					applyEdits(
						document,
						batch,
						[...descriptors.values()].map((record) => record.descriptor),
					);
					const sources = proposed.flatMap((operation) =>
						operation.type === "insert"
							? operation.clips.map((clip) => ({
									assetId: clip.mediaId,
									fingerprint: clip.fingerprint,
									startFrame: clip.sourceIn,
									endFrame: clip.sourceOut,
								}))
							: [],
					);
					return { batch, sources };
				},
			};
			return runAgent(request, options.model, ports, signal);
		},
	};
}
