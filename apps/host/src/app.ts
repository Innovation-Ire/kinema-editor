import { randomUUID } from "node:crypto";
import type { HttpBindings } from "@hono/node-server";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import type { HostConfig } from "./config.ts";
import { assertOwner } from "./connectors/postgres.ts";
import { type Row, transaction } from "./db/pool.ts";
import { appendEvent, assertProjectAccess, HostError, type HostRepository } from "./db/repository.ts";
import { type EditorRouteServices, registerEditorRoutes } from "./editor-routes.ts";
import type { AuthenticatedSession, SessionService } from "./security/sessions.ts";

export type HostEnv = { Bindings: HttpBindings; Variables: { session: AuthenticatedSession; peer: string } };
export type AppServices = {
	config: HostConfig;
	repository: HostRepository;
	sessions: SessionService;
	editor?: EditorRouteServices;
};
const identifier = z.string().min(1).max(256);
const nameSchema = z.object({ name: z.string().trim().min(1).max(200) });
const rangeSchema = z
	.object({
		startFrame: z.number().int().nonnegative(),
		endFrame: z.number().int().positive(),
		occurrenceId: identifier.optional(),
	})
	.refine((r) => r.endFrame > r.startFrame);
const requestSchema = z.object({
	action: z.enum(["discussion", "ask", "edit"]),
	text: z.string().trim().min(1).max(32000),
	expectedRevisionId: identifier.nullable(),
	range: rangeSchema.optional(),
	origin: z
		.object({ commentId: identifier, videoId: identifier, parentId: identifier, revisionId: identifier })
		.optional(),
	followUpRequestId: identifier.optional(),
	idempotencyKey: identifier,
});

export function createHostApp({ config, repository: repo, sessions, editor }: AppServices) {
	const app = new Hono<HostEnv>();
	app.onError((error, c) => {
		if (error instanceof z.ZodError)
			return c.json(
				{
					error: {
						code: "invalid_request",
						message: "Invalid request fields",
						issues: error.issues.map((i) => ({ path: i.path, message: i.message })),
					},
				},
				400,
			);
		if (error instanceof HostError)
			return c.json({ error: { code: error.code, message: error.message } }, error.status as 400);
		console.error("Host request failed", { name: error.name });
		return c.json(
			{ error: { code: "internal_error", message: "The host could not complete this request" } },
			500,
		);
	});
	app.use("*", async (c, next) => {
		c.set("peer", c.env?.incoming?.socket?.remoteAddress ?? "in-process");
		for (const [k, v] of Object.entries(sessions.securityHeaders())) c.header(k, v);
		await next();
	});
	app.get("/health", async (c) => {
		await repo.pool.query("SELECT 1");
		return c.json({ status: "ok", instanceId: process.env.KINEMA_HOST_INSTANCE_ID ?? config.hostId });
	});
	app.get("/api/health", async (c) => {
		await repo.pool.query("SELECT 1");
		return c.json({ status: "ok", hostId: config.hostId });
	});
	app.use("/api/editor/*", async (c, next) => {
		const path = c.req.path;
		if (["/api/editor/session", "/api/editor/setup", "/api/editor/sign-in"].includes(path)) {
			await next();
			return;
		}
		const session = await sessions.authenticate(c.req.raw);
		c.set("session", session);
		if (!["GET", "HEAD", "OPTIONS"].includes(c.req.method)) sessions.assertCsrf(c.req.raw, session);
		await sessions.rateLimit(`session:${session.id}`, 600, 60);
		await next();
	});
	app.get("/api/editor/session", async (c) => {
		const setupRequired = !(await repo.pool.query("SELECT user_id FROM host_owner")).rows.length;
		let session: AuthenticatedSession;
		try {
			session = await sessions.authenticate(c.req.raw);
		} catch (error) {
			if (!(error instanceof HostError) || error.status !== 401) throw error;
			return c.json({ hostId: config.hostId, setupRequired, csrfToken: "", user: null, devices: [] });
		}
		const user = (await repo.pool.query("SELECT id,name FROM users WHERE id=$1", [session.userId])).rows[0];
		return c.json({
			hostId: config.hostId,
			setupRequired: false,
			csrfToken: await sessions.csrf(session),
			user: { id: session.userId, name: user?.name, role: "owner" },
			devices: (await sessions.list(session.userId))
				.filter((d) => !d.revoked_at)
				.map((d) => ({
					id: d.id,
					name: d.device_name,
					current: d.id === session.id,
					lastSeenAt: d.created_at,
				})),
		});
	});
	const loginSchema = z.object({
		email: z.string().email(),
		password: z.string().max(1024),
		deviceName: z.string().min(1).max(200),
	});
	app.post("/api/editor/setup", async (c) => {
		sessions.assertOrigin(c.req.raw);
		const input = loginSchema
			.extend({ name: z.string().min(1).max(200), setupToken: z.string().min(32).max(256) })
			.parse(await c.req.json());
		await sessions.bootstrap(input, c.get("peer") ?? "unknown");
		const grant = await sessions.login(
			input.email,
			input.password,
			input.deviceName,
			c.get("peer") ?? "unknown",
		);
		c.header("Set-Cookie", grant.cookie);
		return c.json({ ok: true }, 201);
	});
	app.post("/api/editor/sign-in", async (c) => {
		sessions.assertOrigin(c.req.raw);
		const input = loginSchema.parse(await c.req.json());
		const grant = await sessions.login(
			input.email,
			input.password,
			input.deviceName,
			c.get("peer") ?? "unknown",
		);
		c.header("Set-Cookie", grant.cookie);
		return c.json({ ok: true });
	});
	app.post("/api/editor/sign-out", async (c) => {
		const s = c.get("session");
		await sessions.revoke(s.userId, s.id);
		c.header("Set-Cookie", sessions.clearCookie());
		return c.json({ ok: true });
	});
	app.post("/api/editor/devices/:id/revoke", async (c) => {
		await sessions.revoke(c.get("session").userId, c.req.param("id"));
		return c.json({ ok: true });
	});
	app.get("/api/editor/storage", async (c) => {
		await assertOwner(repo.pool, c.get("session").userId);
		const { rows } = await repo.pool.query(
			`SELECT kind, COUNT(*) AS files, SUM(size_bytes) AS bytes FROM (
				SELECT DISTINCT 'media' AS kind, local_path, size_bytes FROM host_media WHERE status='ready'
				UNION ALL
				SELECT DISTINCT 'renders', local_path, size_bytes FROM host_artifacts
				UNION ALL
				SELECT DISTINCT 'attachments', blob_id, size_bytes FROM host_legacy_objects
			) AS stored GROUP BY kind ORDER BY kind`,
		);
		return c.json({
			usage: rows.map((row) => ({ kind: row.kind, files: Number(row.files), bytes: Number(row.bytes) })),
		});
	});
	app.get("/api/editor/projects", async (c) => {
		const userId = c.get("session").userId;
		const projects = await repo.pool.query(
			`SELECT p.id,p.name FROM projects p WHERE EXISTS(SELECT 1 FROM host_owner WHERE user_id=$1) OR EXISTS(SELECT 1 FROM host_project_members m WHERE m.project_id=p.id AND m.user_id=$1) ORDER BY p.created_at,p.id`,
			[userId],
		);
		return c.json({
			projects: await Promise.all(
				projects.rows.map(async (p) => ({
					...p,
					sequences: (
						await repo.pool.query(
							"SELECT id,name FROM host_sequences WHERE project_id=$1 ORDER BY created_at,id",
							[p.id],
						)
					).rows,
				})),
			),
		});
	});
	app.post("/api/editor/projects", async (c) => {
		const input = nameSchema.parse(await c.req.json());
		const userId = c.get("session").userId;
		const project = await transaction(repo.pool, async (db) => {
			if (
				!(await db.query("SELECT user_id FROM host_owner WHERE user_id=$1 FOR SHARE", [userId])).rows.length
			)
				throw new HostError("forbidden", "Only the owner can create projects", 403);
			const team = (await db.query("SELECT id FROM teams WHERE slug='personal' FOR SHARE")).rows[0];
			if (!team) throw new Error("Owner workspace is missing");
			const row = (
				await db.query(
					"INSERT INTO projects(id,team_id,name,created_at,updated_at) VALUES($1,$4,$2,$3,$3) RETURNING id,name",
					[randomUUID(), input.name, Date.now(), team.id],
				)
			).rows[0];
			if (!row) throw new Error("Project insert returned no row");
			await appendEvent(db, String(row.id), "project.created", { id: row.id });
			return row;
		});
		return c.json(project, 201);
	});
	if (editor) {
		const routes = new Hono<{ Variables: { session: AuthenticatedSession; peer: string } }>();
		registerEditorRoutes(routes, editor);
		app.route("/", routes);
	}
	app.post("/api/editor/projects/:id/sequences", async (c) => {
		const input = nameSchema.parse(await c.req.json());
		const seq = await repo.createSequence(c.get("session").userId, {
			projectId: c.req.param("id"),
			name: input.name,
			width: 1920,
			height: 1080,
			rateNum: 24,
			rateDen: 1,
			startTimecode: "00:00:00:00",
			audioSampleRate: 48000,
		});
		return c.json({ id: seq.id, name: seq.name }, 201);
	});
	app.post("/api/editor/sequences/:id/requests", async (c) => {
		const input = requestSchema.parse(await c.req.json());
		const userId = c.get("session").userId;
		const seq = await authorizedSequence(repo, userId, c.req.param("id"));
		if (input.action === "discussion") {
			const message = await transaction(repo.pool, async (db) => {
				await assertProjectAccess(db, userId, String(seq.project_id), "read");
				const row = (
					await db.query(
						`INSERT INTO host_discussion(id,sequence_id,author_id,revision_id,body,idempotency_key) VALUES($1,$2,$3,$4,$5,$6)
      ON CONFLICT(author_id,idempotency_key) DO UPDATE SET id=host_discussion.id RETURNING *`,
						[randomUUID(), seq.id, userId, input.expectedRevisionId, input.text, input.idempotencyKey],
					)
				).rows[0];
				if (!row) throw new Error("Discussion insert returned no row");
				if (row.body !== input.text || row.sequence_id !== seq.id)
					throw new HostError("idempotency_conflict", "Request key already used");
				await appendEvent(db, String(seq.project_id), "discussion.created", { id: row.id });
				return row;
			});
			return c.json({ id: message.id }, 201);
		}
		const request = await repo.submit({
			projectId: String(seq.project_id),
			sequenceId: String(seq.id),
			requesterId: userId,
			action: input.action,
			instructions: input.text,
			idempotencyKey: input.idempotencyKey,
			expectedRevisionId: input.expectedRevisionId,
			selectedRange: input.range,
			originalVideoId: input.origin?.videoId,
			originCommentId: input.origin?.commentId,
			originRevisionId: input.origin?.revisionId,
			parentCommentId: input.origin?.parentId,
			followUpRequestId: input.followUpRequestId,
		});
		return c.json({ id: request.id, state: request.state }, 202);
	});
	app.post("/api/editor/jobs/:id/cancel", async (c) => {
		const job = (await repo.pool.query("SELECT request_id FROM host_jobs WHERE id=$1", [c.req.param("id")]))
			.rows[0];
		if (!job) throw new HostError("not_found", "Job not found", 404);
		await repo.cancel(c.get("session").userId, String(job.request_id));
		return c.json({ ok: true });
	});
	app.get("/api/editor/projects/:id/events", async (c) => {
		let cursor = c.req.header("Last-Event-ID") ?? c.req.query("after") ?? "0";
		await repo.events(c.get("session").userId, c.req.param("id"), cursor, 1);
		return streamSSE(c, async (stream) => {
			while (!stream.aborted) {
				try {
					const session = await sessions.authenticate(c.req.raw);
					const events = await repo.events(session.userId, c.req.param("id"), cursor);
					for (const e of events) {
						await stream.writeSSE({ id: String(e.id), event: String(e.type), data: JSON.stringify(e.data) });
						cursor = String(e.id);
					}
					await stream.sleep(500);
				} catch {
					await stream.close();
					break;
				}
			}
		});
	});
	return app;
}
export async function authorizedSequence(repo: HostRepository, userId: string, id: string): Promise<Row> {
	return transaction(repo.pool, async (db) => {
		const seq = (await db.query("SELECT * FROM host_sequences WHERE id=$1", [id])).rows[0];
		if (!seq) throw new HostError("not_found", "Sequence not found", 404);
		await assertProjectAccess(db, userId, String(seq.project_id), "read");
		return seq;
	});
}
