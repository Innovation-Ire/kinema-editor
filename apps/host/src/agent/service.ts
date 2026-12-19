import { z } from "zod";
import {
	type EditOperation,
	EditOperationSchema,
	type SequenceDocument,
} from "../../../../shared/editor/schema.ts";
import { applyEdits, SequenceValidationError } from "../../../../shared/editor/sequence.ts";
import { PostgresDownloadSink } from "../connectors/download.ts";
import type { AgentModel } from "../connectors/model.ts";
import type { ConnectionService } from "../connectors/service.ts";
import type { Row } from "../db/pool.ts";
import { HostError, type HostRepository, type Lease } from "../db/repository.ts";
import type { MediaRecord } from "../media/contracts.ts";
import type { MediaService } from "../media/service.ts";
import { type MusicService, sharedMusicService } from "../music/service.ts";
import { previewGraphics } from "../render/graphics.ts";
import { SceneError, sceneSvg } from "../render/scene.ts";
import { appendAgentProgress, createActivityObserver, observePorts } from "./activity.ts";
import { firstCut } from "./first-cut.ts";
import {
	type AgentOutcome,
	type AgentPorts,
	type AgentRequest,
	type Evidence,
	requestsMusic,
	runAgent,
} from "./loop.ts";

const editBatch = z.array(EditOperationSchema).min(1).max(100);
const editBatchSchema = z.toJSONSchema(
	z
		.array(z.union(EditOperationSchema.options.filter((op) => op.shape.type.value !== "restore")))
		.min(1)
		.max(100),
	{ reused: "ref" },
);

export type AgentContext = { userId: string; lease?: Lease };
export type AgentServiceOptions = {
	music?: MusicService<AgentContext>;
	repository: HostRepository;
	media: MediaService<AgentContext>;
	importer?: MediaService<AgentContext>;
	model: AgentModel;
	connections: ConnectionService;
	/** Private directory included in the importer's approved import roots; never a user-supplied path. */
	driveStagingDirectory: string;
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
					editBatchSchema,
				}),
			};
			const context: AgentContext = { userId: request.requesterId, lease };
			const records = new Map<string, MediaRecord>();
			const musicAssets = new Set<string>();
			const music = () =>
				options.music ?? sharedMusicService({ media: options.media, database: options.repository.pool });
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
			const report = async (status: string, tool?: string) => {
				await authorize(false);
				await appendAgentProgress(options.repository.pool, lease, request, { status, tool });
			};
			const observe = createActivityObserver(signal, async (event) => {
				if (event.state !== "cancelled") await authorize(false);
				await appendAgentProgress(options.repository.pool, lease, request, event);
			});
			const model: AgentModel = {
				turn: (history, instructions, turnSignal) =>
					observe("model.turn", () => options.model.turn(history, instructions, turnSignal)),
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
							importer: options.importer,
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
							await report("Downloading original", "drive.download");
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
			const picture = document.clips
				.filter((c) => document.tracks.some((t) => t.id === c.trackId && t.kind === "video"))
				.sort((a, b) => a.timelineStart - b.timelineStart);
			request.shotFrames = picture.map((c) => c.timelineStart + Math.floor(c.duration / 2));
			const timelineFrames = Math.max(0, ...document.clips.map((clip) => clip.timelineStart + clip.duration));
			const getFrame = async (frame: number, layers?: unknown) => {
				if (!Number.isSafeInteger(frame) || frame < 0 || frame >= timelineFrames) return;
				const target = picture.find((c) => c.timelineStart <= frame && frame < c.timelineStart + c.duration);
				await report(`Reading frame ${frame}`, "timeline.frame");
				if (!target)
					return {
						clipId: "timeline-gap",
						frame,
						image: (
							await previewGraphics(undefined, document, frame, layers ?? document.graphics ?? [])
						).toString("base64"),
					};
				const media = await options.media.resolve(
					context,
					request.projectId,
					target.mediaId,
					target.fingerprint,
				);
				const rate = media.descriptor.frameRate.numerator / media.descriptor.frameRate.denominator;
				const seconds = Math.min(
					(target.sourceOut - 1) / rate,
					target.sourceIn / rate +
						((frame - target.timelineStart) * document.frameRate.denominator) / document.frameRate.numerator,
				);
				const res = await options.media.thumbnail(
					context,
					request.projectId,
					target.mediaId,
					seconds,
					640,
					signal,
				);
				if (
					!res.ok ||
					res.headers.get("content-type") !== "image/jpeg" ||
					Number(res.headers.get("content-length")) > 1500000
				) {
					await res.body?.cancel();
					throw new HostError("invalid_frame", "Unable to inspect the requested frame.");
				}
				const image = Buffer.from(await res.arrayBuffer());
				const graphics = layers ?? document.graphics;
				if (graphics !== undefined) {
					await report(`Previewing graphics at frame ${frame}`, "graphics.preview");
					return {
						clipId: target.id,
						frame,
						image: (await previewGraphics(image, document, frame, graphics)).toString("base64"),
					};
				}
				return { clipId: target.id, frame, image: image.toString("base64") };
			};
			const point = z.object({ startFrame: z.number().int().nonnegative() }).safeParse(row.selected_range);
			if (point.success)
				request.preview = await observe("timeline.frame", () => getFrame(point.data.startFrame));
			const ports: AgentPorts<EditOperation[]> = {
				frame: getFrame,
				musicSearch: async (_request, query, page) => {
					if (!requestsMusic(request.brief))
						throw new HostError("music_brief_required", "Explicit music sourcing brief required", 403);
					await authorize(false);
					await options.media.options.authorize(context, request.projectId, "read");
					const result = await music().catalog.search(query, page, signal);
					await authorize(false);
					return result;
				},
				musicImport: async (_request, id) => {
					if (request.action !== "edit" || !requestsMusic(request.brief))
						throw new HostError("read_only", "Only an explicit music edit can import", 403);
					await authorize(true);
					await options.media.options.authorize(context, request.projectId, "import");
					const { record, provenance } = await music().importer.import(
						context,
						request.projectId,
						id,
						signal,
						() => authorize(true),
					);
					await authorize(true);
					const verified = await options.media.resolve(
						context,
						request.projectId,
						record.id,
						record.fingerprint,
					);
					if (!verified.descriptor.hasAudio)
						throw new HostError("invalid_music", "Imported music has no audio", 400);
					records.set(verified.id, verified);
					aliases.set(verified.id, verified.id);
					musicAssets.add(verified.id);
					return {
						assetId: verified.id,
						fingerprint: verified.fingerprint,
						frameRate: verified.descriptor.frameRate,
						durationFrames: verified.descriptor.durationFrames,
						streams: verified.probe.streams.map(({ index, kind }) => ({ index, kind })),
						provenance,
					};
				},
				authorize: async (_request, operation) =>
					authorize(operation === "import" || operation === "propose"),
				recordUsage: (_request, tokens) =>
					options.connections.repository.recordUsage(request.requesterId, request.projectId, tokens),
				status: (_request, status, _signal, tool) => report(status, tool),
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
				inspect: async (_request, assetId, _signal, range = {}) => {
					const record = await resolve(assetId);
					const rate = record.descriptor.frameRate.numerator / record.descriptor.frameRate.denominator;
					await authorize(false);
					const inspected = await options.media.inspect(
						context,
						request.projectId,
						record.id,
						{
							startSeconds: range.startFrame === undefined ? undefined : range.startFrame / rate,
							endSeconds: range.endFrame === undefined ? undefined : range.endFrame / rate,
							sampleCount: range.sampleCount ?? 6,
							adjacentFrames: range.adjacentFrames ?? 0,
						},
						signal,
					);
					await authorize(false);
					const evidence: Evidence = {
						assetId,
						frameRate: record.descriptor.frameRate,
						streams: record.probe.streams.map(({ index, kind }) => ({ index, kind })),
						fingerprint: inspected.fingerprint,
						startFrame: inspected.startFrame,
						endFrame: inspected.endFrame,
						stills: inspected.stills,
						transcript: inspected.transcript.cues
							.slice(0, 500)
							.map((cue) => ({
								startFrame: Math.max(inspected.startFrame, Math.floor(cue.start * rate)),
								endFrame: Math.min(inspected.endFrame, Math.ceil(cue.end * rate)),
								text: cue.text.slice(0, 4000),
							}))
							.filter((cue) => cue.endFrame > cue.startFrame),
					};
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
					const parsed = editBatch.safeParse(value);
					if (!parsed.success)
						throw new HostError(
							"invalid_batch",
							`Invalid edit field at batch.${parsed.error.issues[0]?.path.join(".")}. Check the operation schema and propose a corrected batch.`,
							400,
						);
					const proposed = parsed.data;
					for (const operation of proposed) {
						if (operation.type !== "insert") continue;
						for (const clip of operation.clips) {
							if (!musicAssets.has(clip.mediaId)) continue;
							const record = records.get(clip.mediaId);
							if (
								!document.tracks.some((track) => track.id === clip.trackId && track.kind === "audio") ||
								!record?.probe.streams.some(
									(stream) => stream.index === clip.streamIndex && stream.kind === "audio",
								)
							)
								throw new HostError(
									"invalid_batch",
									"Selected music may only be placed as audio on an audio track",
									400,
								);
						}
					}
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
					try {
						applyEdits(
							document,
							batch,
							[...descriptors.values()].map((record) => record.descriptor),
						);
					} catch (error) {
						if (error instanceof SequenceValidationError)
							throw new HostError(
								"invalid_batch",
								"Check graphic bounds, source ranges, timing and linked clips. Return a corrected batch.",
								400,
							);
						throw error;
					}
					for (const operation of batch) {
						if (operation.type !== "graphics") continue;
						for (const [index, layer] of operation.layers.entries()) {
							if (!layer.program) continue;
							const duration = layer.endFrame - layer.startFrame;
							const rate = document.frameRate;
							for (const frame of new Set([0, Math.floor(duration / 2), duration - 1])) {
								signal.throwIfAborted();
								try {
									await sceneSvg(layer.program, frame, duration, rate.numerator / rate.denominator);
								} catch (error) {
									if (!(error instanceof SceneError)) throw error;
									throw new HostError(
										"invalid_batch",
										`Correct graphics layer ${index} at local frame ${frame}. ${error.message}`,
										400,
									);
								}
							}
						}
					}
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
			const observedPorts = observePorts(ports, observe);
			if (row.firstCutMedia !== undefined) {
				if (document.clips.length)
					throw new HostError("invalid_action", "First cut requires an empty sequence.");
				return firstCut(request, row.firstCutMedia, { ...options, model }, context, observedPorts, signal);
			}
			return runAgent(request, model, observedPorts, signal);
		},
	};
}
