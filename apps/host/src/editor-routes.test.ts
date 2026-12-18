import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { SequenceDocument } from "../../../shared/editor/schema.ts";
import { applyEdits } from "../../../shared/editor/sequence.ts";
import type { Pool } from "./db/pool.ts";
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
	function fixture() {
		const query = vi.fn(async (sql: string, values?: unknown[]) => ({
			rows: sql.includes("INSERT INTO host_discussion")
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
					? [{ id: "a" }]
					: sql.includes("FROM host_sequences")
						? [{ id: "seq", project_id: "project", name: "Cut" }]
						: sql.includes("FROM users")
							? [{ id: "owner" }]
							: sql.includes("FROM projects")
								? [{ id: "project" }]
								: sql.includes("FROM host_owner")
									? [{ user_id: "owner" }]
									: sql.includes("FROM host_revisions")
										? [{ id: "r", sequence_id: "seq", snapshot: document }]
										: [],
			rowCount: 1,
		}));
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
		return { app, submit, query };
	}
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
});
