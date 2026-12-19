import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { SequenceDocument } from "../../../shared/editor/schema.ts";
import { applyEdits } from "../../../shared/editor/sequence.ts";
import { EditorActivitySchema } from "../../../shared/operations/editor.ts";
import type { Pool, QueryResult } from "./db/pool.ts";
import { HostError, HostRepository } from "./db/repository.ts";
import {
	durationFrames,
	type EditorRouteServices,
	jobDTO,
	registerEditorRoutes,
	revisionDTO,
	sourceOperations,
} from "./editor-routes.ts";
import type { MediaRecord } from "./media/contracts.ts";
import type { AuthenticatedSession } from "./security/sessions.ts";

const document: SequenceDocument = {
	version: 1,
	width: 1920,
	height: 1080,
	frameRate: { numerator: 24, denominator: 1 },
	sampleRate: 48000,
	startTimecode: "00:00:00:00",
	dropFrame: false,
	tracks: [
		{ id: "picture", kind: "video", role: "picture" },
		{ id: "dialogue", kind: "audio", role: "linked" },
		{ id: "music", kind: "audio", role: "independent" },
	],
	clips: [],
};
const media: MediaRecord = {
	id: "a",
	projectId: "project",
	fingerprint: "abc",
	filename: "a.mov",
	contentType: "video/quicktime",
	size: 100,
	path: "/private/a.mov",
	descriptor: {
		id: "a",
		fingerprint: "abc",
		filename: "a.mov",
		frameRate: { numerator: 24, denominator: 1 },
		durationFrames: 100,
		hasVideo: true,
		hasAudio: true,
		variableFrameRate: false,
	},
	probe: {
		duration: 100 / 24,
		variableFrameRate: false,
		streams: [
			{ index: 0, kind: "video", codec: "h264" },
			{ index: 1, kind: "audio", codec: "aac" },
		],
	},
};
describe("host editor DTOs", () => {
	it("does not leak filesystem paths through revisions or jobs", () => {
		const url = (id: string) => `/api/editor/artifacts/${id}`;
		expect(
			revisionDTO(
				{
					id: "r",
					snapshot: document,
					created_at: new Date(0),
					artifact_id: "artifact",
					local_path: "/private/a",
				},
				{ name: "Cut" },
				url,
			),
		).toMatchObject({
			previewUrl: "/api/editor/artifacts/artifact",
			createdAt: "1970-01-01T00:00:00.000Z",
			durationFrames: 0,
		});
		const dto = jobDTO(
			{
				id: "j",
				request_id: "q",
				state: "running",
				request_state: "rendering",
				original_revision_id: "r",
				progress: 0.5,
				local_path: "/private/a",
			},
			url,
		);
		expect(dto).toMatchObject({ state: "rendering", canCancel: true, canRetry: false, revisionId: "r" });
		expect(JSON.stringify(dto)).not.toContain("/private");
	});
	it("creates repeated source occurrences with independent linked audio/video trims", () => {
		const operations = sourceOperations(
			document,
			[
				{ mediaId: "a", sourceInFrame: 10, sourceOutFrame: 20 },
				{ mediaId: "a", sourceInFrame: 30, sourceOutFrame: 60 },
			],
			[media],
		);
		const snapshot = applyEdits(document, operations, [media.descriptor]);
		expect(durationFrames(snapshot)).toBe(40);
		expect(snapshot.clips).toHaveLength(4);
		expect(new Set(snapshot.clips.map((c) => c.id)).size).toBe(4);
		expect(
			snapshot.clips
				.filter((c) => c.trackId === "picture")
				.map((c) => [c.sourceIn, c.sourceOut, c.timelineStart]),
		).toEqual([
			[10, 20, 0],
			[30, 60, 10],
		]);
	});
	it("rejects unavailable source ranges", () => {
		expect(() =>
			sourceOperations(document, [{ mediaId: "a", sourceInFrame: 0, sourceOutFrame: 101 }], [media]),
		).toThrow();
	});
});
describe("host editor HTTP boundaries", () => {
	function fixture(options: { owner?: boolean; foreign?: boolean; missing?: boolean } = {}) {
		const select = {
			id: "select-a",
			video_id: "video-a",
			start_seconds: 0.5,
			end_seconds: 1.5,
			source_project_id: options.foreign ? "other" : "project",
		};
		const query = vi.fn(
			async (sql: string, values?: unknown[]): Promise<QueryResult> => ({
				rows: sql.includes("FROM unnest")
					? options.missing
						? []
						: (values?.[0] as string[]).map(() => ({ ...select }))
					: sql.includes("FROM stringouts")
						? [{ id: "stringout" }]
						: sql.includes("FROM stringout_items")
							? [{ ...select }, { ...select }]
							: sql.includes("FROM host_jobs j JOIN host_requests")
								? [{ id: "job", request_id: "request", state: "queued", revision_id: "r", progress: 0 }]
								: sql.includes("INSERT INTO host_discussion")
									? [
											{
												id: "discussion",
												sequence_id: values?.[1],
												author_id: values?.[2],
												revision_id: values?.[3],
												body: values?.[4],
											},
										]
									: sql.includes("FROM host_media")
										? [{ id: "a", video_id: "video-a" }]
										: sql.includes("FROM host_sequences")
											? [{ id: "seq", project_id: "project", name: "Cut" }]
											: sql.includes("FROM users")
												? [{ id: "owner" }]
												: sql.includes("FROM projects")
													? [{ id: "project" }]
													: sql.includes("FROM host_owner")
														? options.owner === false
															? []
															: [{ user_id: "owner" }]
														: sql.includes("FROM host_revisions")
															? [{ id: "r", sequence_id: "seq", snapshot: document }]
															: [],
				rowCount: 1,
			}),
		);
		const pool = { query, connect: async () => ({ query, release() {} }), end: async () => {} } as Pool;
		const repository = new HostRepository(pool);
		const submit = vi.spyOn(repository, "submit");
		const app = new Hono<{ Variables: { session: AuthenticatedSession; peer: string } }>();
		app.use("*", async (c, next) => {
			c.set("session", { userId: "owner" } as AuthenticatedSession);
			await next();
		});
		app.onError((e, c) => c.json({ error: e.message }, e instanceof HostError ? (e.status as 400) : 400));
		const services: EditorRouteServices = {
			repository,
			media: { resolve: async () => media },
			artifactUrl: (id) => `/artifacts/${id}`,
			modelStatus: async () => ({
				status: "disconnected",
				model: null,
				reasoning: null,
				verifiedAt: null,
				backgroundAuthorized: false,
				message: null,
			}),
		};
		registerEditorRoutes(app, services);
		return { app, submit, query, select, services };
	}
	it("reloads only the authorized request's public activity", async () => {
		const { app, query } = fixture();
		const original = query.getMockImplementation();
		if (!original) throw new Error("Missing fixture query");
		query.mockImplementation(async (sql, values) => {
			if (sql.includes("FROM host_jobs WHERE id"))
				return {
					rows: [
						{
							request_id: `request-${values?.[0]}`,
							sequence_id: "seq",
							created_at: new Date(0),
							state: "running",
							fence: "1",
						},
					],
					rowCount: 1,
				};
			if (sql.includes("FROM host_events")) {
				expect(sql).toContain("data->>'requestId'=j.request_id");
				expect(sql).toContain("j.sequence_id=$2 AND r.project_id=$3");
				expect(values).toEqual([values?.[0], "seq", "project"]);
				return {
					rows: [
						{
							created_at: new Date(0),
							state: "running",
							fence: "1",
							events: [
								{
									id: `request-${values?.[0]}`,
									created_at: new Date(0),
									type: "request.progress",
									tool: "model.turn",
									call_id: `request-${values?.[0]}`,
									activity_state: "running",
									fence: "1",
									status: "private provider text",
									args: "private",
								},
							],
						},
					],
					rowCount: 1,
				};
			}
			return original(sql, values);
		});
		const one = EditorActivitySchema.parse(await (await app.request("/api/editor/jobs/one/activity")).json());
		const two = EditorActivitySchema.parse(await (await app.request("/api/editor/jobs/two/activity")).json());
		expect(one.events[0]).toMatchObject({
			callId: "request-one",
			label: "Preparing a response",
			state: "running",
		});
		expect(two.events[0]?.callId).toBe("request-two");
		expect(await (await app.request("/api/editor/jobs/one/activity")).json()).toEqual(one);
		expect(JSON.stringify(one)).not.toContain("private");
	});
	it("uses the current snapshot when cancellation or takeover follows the authorization lookup", async () => {
		for (const terminal of ["cancelled", "running"]) {
			const { app, query } = fixture();
			const original = query.getMockImplementation();
			if (!original) throw new Error("Missing fixture query");
			query.mockImplementation(async (sql, values) => {
				if (sql.includes("FROM host_jobs WHERE id"))
					return { rows: [{ sequence_id: "seq", state: "running", fence: "1" }], rowCount: 1 };
				if (sql.includes("FROM host_events")) {
					expect(sql).toContain("SELECT j.created_at,j.state,j.fence");
					return {
						rows: [
							{
								created_at: new Date(0),
								state: terminal,
								fence: "2",
								events: [
									{
										id: "1",
										created_at: new Date(0),
										type: "request.progress",
										tool: "media.search",
										call_id: "call",
										activity_state: "running",
										fence: "1",
									},
								],
							},
						],
						rowCount: 1,
					};
				}
				return original(sql, values);
			});
			const response = await app.request("/api/editor/jobs/job/activity");
			expect(response.status).toBe(200);
			const activity = EditorActivitySchema.parse(await response.json());
			expect(activity.events[0]).toMatchObject({ state: "running", currentState: "cancelled" });
		}
	});

	it("denies activity before reading events after project access is revoked", async () => {
		const { app, query } = fixture({ owner: false });
		const original = query.getMockImplementation();
		if (!original) throw new Error("Missing fixture query");
		query.mockImplementation(async (sql, values) =>
			sql.includes("FROM host_jobs WHERE id")
				? {
						rows: [
							{
								request_id: "request",
								sequence_id: "seq",
								created_at: new Date(0),
								state: "running",
								fence: "1",
							},
						],
						rowCount: 1,
					}
				: original(sql, values),
		);
		expect((await app.request("/api/editor/jobs/job/activity")).status).toBe(403);
		expect(query.mock.calls.some(([sql]) => sql.includes("FROM host_events"))).toBe(false);
	});
	it("rejects unverified model requests before queuing inference", async () => {
		const { app, submit } = fixture();
		const response = await app.request("/api/editor/sequences/seq/requests", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				action: "ask",
				text: "What is here?",
				expectedRevisionId: "r",
				idempotencyKey: "ask",
			}),
		});
		expect(response.status).toBe(409);
		expect(submit).not.toHaveBeenCalled();
	});
	it("rejects portable exports without a matching preflight and original consent", async () => {
		const { app, submit } = fixture();
		const response = await app.request("/api/editor/sequences/seq/exports", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				revisionId: "r",
				format: "portable",
				preflightId: "forged",
				fullOriginalConsent: false,
				acceptedWarnings: [],
				idempotencyKey: "export",
			}),
		});
		expect(response.status).toBe(409);
		expect(submit).not.toHaveBeenCalled();
	});
	it("rejects empty source sequence creation before writes", async () => {
		const { app, query } = fixture();
		const response = await app.request("/api/editor/projects/project/sequences", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ name: "Empty", sourceRanges: [], idempotencyKey: "empty" }),
		});
		expect(response.status).toBe(400);
		expect(query).not.toHaveBeenCalled();
	});
	it("saves ordinary discussion without invoking or queuing the model", async () => {
		const { app, submit, query } = fixture();
		const response = await app.request("/api/editor/sequences/seq/requests", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				action: "discussion",
				text: "Keep this moment",
				expectedRevisionId: "r",
				idempotencyKey: "discussion",
			}),
		});
		expect(response.status).toBe(201);
		expect(submit).not.toHaveBeenCalled();
		expect(query.mock.calls.some(([sql]) => sql.includes("INSERT INTO host_discussion"))).toBe(true);
	});
	it("persists initial source snapshot and queued render in one transaction", async () => {
		const { app, submit, query } = fixture();
		const response = await app.request("/api/editor/projects/project/sequences", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				name: "First cut",
				sourceRanges: [{ mediaId: "a", sourceInFrame: 0, sourceOutFrame: 24 }],
				idempotencyKey: "init",
			}),
		});
		expect(response.status).toBe(201);
		expect(submit).not.toHaveBeenCalled();
		const sql = query.mock.calls.map(([sql]) => sql);
		expect(sql.some((s) => s.includes("INSERT INTO host_revisions"))).toBe(true);
		expect(sql.some((s) => s.includes("INSERT INTO host_jobs"))).toBe(true);
		expect(sql.at(-1)).toBe("COMMIT");
	});
	it("creates a queued cut from snapshotted select IDs without publishing a fake head", async () => {
		const { app, query, select } = fixture();
		const response = await app.request("/api/editor/projects/project/sequences", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				name: "Select cut",
				selectIds: ["select-a", "select-a"],
				idempotencyKey: "select-init",
			}),
		});
		expect(response.status).toBe(201);
		const saved = query.mock.calls.find(([sql]) => sql.includes("INSERT INTO host_revisions"));
		const snapshot = JSON.parse(String(saved?.[1]?.[4]));
		expect(snapshot.clips).toHaveLength(4);
		expect(
			snapshot.clips
				.filter((c: { trackId: string }) => c.trackId === "picture")
				.map((c: { sourceIn: number; sourceOut: number; timelineStart: number }) => [
					c.sourceIn,
					c.sourceOut,
					c.timelineStart,
				]),
		).toEqual([
			[12, 36, 0],
			[12, 36, 24],
		]);
		select.start_seconds = 2;
		expect(snapshot.clips[0].sourceIn).toBe(12);
		const job = query.mock.calls.find(([sql]) => sql.includes("INSERT INTO host_jobs"));
		expect(JSON.parse(String(job?.[1]?.[3])).selections).toHaveLength(2);
		expect(
			query.mock.calls.some(
				([sql]) => sql.includes("INSERT INTO host_publications") || sql.includes("SET head_revision_id"),
			),
		).toBe(false);
	});
	it("appends a snapshotted stringout against the pinned revision with stable retry IDs", async () => {
		const { app, submit } = fixture();
		submit.mockResolvedValue({ id: "request", state: "queued" });
		const send = () =>
			app.request("/api/editor/sequences/seq/sources", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ expectedRevisionId: "r", stringoutId: "stringout", idempotencyKey: "append" }),
			});
		expect((await send()).status).toBe(202);
		expect((await send()).status).toBe(202);
		const input = submit.mock.calls[0]?.[0];
		expect(input?.expectedRevisionId).toBe("r");
		expect(input?.profile).toEqual(submit.mock.calls[1]?.[0]?.profile);
		expect((input?.profile as { selections: unknown[] }).selections).toHaveLength(2);
	});
	it("rejects missing selects and out-of-project stringout items before any sequence writes", async () => {
		for (const options of [{ missing: true }, { foreign: true }]) {
			const { app, query } = fixture(options);
			const response = await app.request("/api/editor/projects/project/sequences", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					name: "Bad",
					...(options.missing ? { selectIds: ["missing"] } : { stringoutId: "foreign" }),
					idempotencyKey: "bad",
				}),
			});
			expect([400, 404]).toContain(response.status);
			expect(query.mock.calls.some(([sql]) => sql.includes("INSERT INTO host_sequences"))).toBe(false);
		}
	});
	it("requires shared-contract owner authorization for initial assembly", async () => {
		const { app, query } = fixture({ owner: false });
		const response = await app.request("/api/editor/projects/project/sequences", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ name: "Forbidden", selectIds: ["select-a"], idempotencyKey: "deny" }),
		});
		expect(response.status).toBe(403);
		expect(query.mock.calls.some(([sql]) => sql.includes("INSERT INTO host_sequences"))).toBe(false);
	});
	it("rejects mixed source modes rather than silently ignoring selections", async () => {
		const { app, query } = fixture();
		const response = await app.request("/api/editor/projects/project/sequences", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				name: "Mixed",
				selectIds: ["select-a"],
				sourceRanges: [{ mediaId: "a", sourceInFrame: 0, sourceOutFrame: 24 }],
				idempotencyKey: "mixed",
			}),
		});
		expect(response.status).toBe(400);
		expect(query).not.toHaveBeenCalled();
	});
	it("persists the exact origin comment and revision and inherits them for follow-ups", async () => {
		const { app, query, services } = fixture();
		services.modelStatus = async () => ({
			status: "connected",
			model: "verified",
			reasoning: null,
			verifiedAt: new Date(0).toISOString(),
			backgroundAuthorized: false,
			message: null,
		});
		const fallback = query.getMockImplementation();
		if (!fallback) throw new Error("Missing fixture query");
		const persisted: Record<string, unknown>[] = [];
		query.mockImplementation(async (sql, values) => {
			let rows: Record<string, unknown>[] | undefined;
			if (sql.includes("SELECT c.id FROM comments c JOIN host_publications")) rows = [{ id: values?.[0] }];
			else if (sql.includes("FROM videos WHERE")) rows = [{ id: "video-origin" }];
			else if (sql.includes("SELECT id,parent_id FROM comments"))
				rows = [{ id: values?.[0], parent_id: "thread-root" }];
			else if (sql.includes("SELECT id FROM comments")) rows = [{ id: "thread-root" }];
			else if (sql.includes("SELECT r.id,p.video_id FROM host_revisions"))
				rows = [{ id: "revision-origin", video_id: "video-origin" }];
			else if (sql.includes("SELECT * FROM host_requests WHERE id=$1"))
				rows = persisted.filter((r) => r.id === values?.[0]);
			else if (sql.includes("SELECT revision_id FROM host_publications WHERE request_id"))
				rows = [{ revision_id: "revision-result" }];
			else if (sql.includes("INSERT INTO host_requests")) {
				const row = {
					id: values?.[0],
					project_id: values?.[1],
					sequence_id: values?.[2],
					original_revision_id: values?.[8],
					original_video_id: values?.[10],
					parent_comment_id: values?.[11],
					origin_comment_id: values?.[14],
					origin_revision_id: values?.[15],
					state: "queued",
				};
				persisted.push(row);
				rows = [row];
			}
			return rows
				? ({ rows, rowCount: rows.length } as Awaited<ReturnType<typeof fallback>>)
				: fallback(sql, values);
		});
		const send = (body: Record<string, unknown>) =>
			app.request("/api/editor/sequences/seq/requests", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					action: "edit",
					text: "Adjust this moment",
					expectedRevisionId: "revision-current",
					...body,
				}),
			});
		const origin = {
			commentId: "reply-comment",
			parentId: "thread-root",
			videoId: "video-origin",
			revisionId: "revision-origin",
		};
		expect((await send({ idempotencyKey: "origin-request", origin })).status).toBe(202);
		expect(persisted[0]).toMatchObject({
			original_revision_id: "revision-current",
			parent_comment_id: "thread-root",
			origin_comment_id: "reply-comment",
			origin_revision_id: "revision-origin",
		});
		expect((await send({ idempotencyKey: "followup", followUpRequestId: persisted[0]?.id })).status).toBe(
			202,
		);
		expect(persisted[1]).toMatchObject({
			original_revision_id: "revision-result",
			original_video_id: "video-origin",
			parent_comment_id: "thread-root",
			origin_comment_id: "reply-comment",
			origin_revision_id: "revision-origin",
		});
		for (const changed of [{ commentId: "different-reply" }, { revisionId: "different-revision" }]) {
			const response = await send({
				idempotencyKey: JSON.stringify(changed),
				followUpRequestId: persisted[0]?.id,
				origin: { ...origin, ...changed },
			});
			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({
				error: "Follow-up cannot move the original thread context",
			});
		}
		expect(persisted).toHaveLength(2);
	});
});
