import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { Client, Pool, Queryable, Row } from "../db/pool.ts";
import type { CredentialStore } from "./credentials.ts";
import { PlanModel } from "./model.ts";
import { HostOAuth } from "./oauth.ts";
import { ConnectorRepository, initializeConnectorSchema } from "./postgres.ts";
import { type ConnectionEnv, ConnectionService, createConnectionRoutes } from "./service.ts";

function fixture() {
	const queries: Array<{ sql: string; values: unknown[] }> = [];
	let owner = true;
	let state: Row = { state: "connected", background_authorized: true };
	const query: Queryable["query"] = async <T extends Row>(sql: string, values: unknown[] = []) => {
		queries.push({ sql, values });
		let rows: Row[] = [];
		const rowCount = 1;
		if (sql.includes("FROM host_owner")) rows = owner ? [{ user_id: "owner" }] : [];
		else if (sql.includes("FROM users")) rows = [{ id: "owner" }];
		else if (sql.includes("FROM projects")) rows = [{ id: "project" }];
		else if (sql.includes("FROM host_model_connection")) rows = [state];
		else if (sql.includes("UPDATE host_model_connection SET background_authorized"))
			state = { ...state, background_authorized: values[0] };
		else if (sql.includes("UPDATE host_model_connection SET state='disconnected'"))
			state = { ...state, state: "disconnected", background_authorized: false };
		return { rows: rows as T[], rowCount };
	};
	const client: Client = { query, release() {} };
	const pool: Pool = {
		query,
		async connect() {
			return client;
		},
		async end() {},
	};
	return {
		pool,
		queries,
		revoke: () => {
			owner = false;
		},
	};
}
describe("concrete PostgreSQL connector adapter", () => {
	it("initializes only host metadata and usage, never token columns", async () => {
		const f = fixture();
		await initializeConnectorSchema(f.pool);
		const sql = f.queries.map((q) => q.sql).join("\n");
		expect(sql).toContain("credential_ref");
		expect(sql).toContain("host_agent_reservations");
		expect(sql).not.toContain("access_token");
		expect(sql).not.toContain("refresh_token");
	});
	it("adds each turn's actual usage to project and requester totals without a quota", async () => {
		const f = fixture();
		const repo = new ConnectorRepository(f.pool);
		await repo.recordUsage("owner", "project", 2_000_000);
		await repo.recordUsage("owner", "project", 20);
		const writes = f.queries.filter((q) => q.sql.includes("INSERT INTO host_agent_usage"));
		expect(writes.map((q) => q.values)).toEqual([
			["project:project", "requester:owner", 2_000_000],
			["project:project", "requester:owner", 20],
		]);
		expect(writes[0]?.sql).toContain(
			"ON CONFLICT(bucket,day) DO UPDATE SET tokens=host_agent_usage.tokens+EXCLUDED.tokens",
		);
		expect(f.queries.some((q) => q.sql.includes("host_agent_reservations"))).toBe(false);
	});
	it("rejects invalid counts and revoked access before recording usage", async () => {
		const f = fixture();
		const repo = new ConnectorRepository(f.pool);
		await expect(repo.recordUsage("owner", "project", -1)).rejects.toThrow("Invalid model usage");
		await expect(repo.recordUsage("owner", "project", 0.5)).rejects.toThrow("Invalid model usage");
		f.revoke();
		await expect(repo.recordUsage("owner", "project", 20)).rejects.toMatchObject({ code: "forbidden" });
		expect(f.queries.some((q) => q.sql.includes("host_agent_usage"))).toBe(false);
	});
	it("does not expose filenames, Drive IDs or credential references in opaque asset IDs", async () => {
		const f = fixture();
		const repo = new ConnectorRepository(f.pool);
		await expect(repo.remoteAsset("project", "drive:unknown")).rejects.toThrow("no longer available");
		expect(f.queries.at(-1)?.sql).toContain("discovery->>'assetId'=$2");
	});
});
function routerFixture() {
	const f = fixture();
	const store: CredentialStore = {
		async read() {
			return null;
		},
		async write() {},
		async remove() {},
	};
	const service = new ConnectionService({
		repository: new ConnectorRepository(f.pool),
		credentials: store,
		oauth: new HostOAuth(store),
		model: new PlanModel(async () => "fixture"),
	});
	const app = new Hono<ConnectionEnv>();
	app.use("*", async (c, next) => {
		c.set("session", { userId: "owner" });
		await next();
	});
	app.onError((error, c) => c.json({ message: error.message }, 403));
	app.route("/api/editor", createConnectionRoutes(service));
	app.get("/api/editor/unrelated", (c) => c.json({ ok: true }));
	return { ...f, app, service };
}
describe("owner-only connection HTTP routes", () => {
	it("matches the existing editor DTO and background permission body", async () => {
		const f = routerFixture();
		const response = await f.app.request("/api/editor/model");
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			status: "connected",
			backgroundAuthorized: true,
			model: null,
			verifiedAt: null,
		});
		const saved = await f.app.request("/api/editor/model/background", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ authorized: false }),
		});
		expect(saved.status).toBe(200);
		await expect(f.service.assertBackground()).rejects.toThrow("background");
	});
	it("denies non-owner controls without restricting unrelated editor routes", async () => {
		const f = routerFixture();
		f.revoke();
		expect(
			(
				await f.app.request("/api/editor/model/background", {
					method: "POST",
					body: '{"authorized":true}',
					headers: { "content-type": "application/json" },
				})
			).status,
		).toBe(403);
		expect((await f.app.request("/api/editor/unrelated")).status).toBe(200);
	});
	it("gives headless instructions rather than a broken remote-browser loopback redirect", async () => {
		const f = routerFixture();
		const response = await f.app.request("/api/editor/model/connect", {
			method: "POST",
			body: '{"backgroundAuthorized":true}',
			headers: { "content-type": "application/json" },
		});
		const body = z
			.object({ authorizationUrl: z.string().optional(), instructions: z.string() })
			.strict()
			.parse(await response.json());
		expect(body.authorizationUrl).toBeUndefined();
		expect(body.instructions).toContain("host-specific usage attribution");
		expect(body.instructions).toContain("Kinema device-session revocation is separate");
	});
});

it("binds query and keyset cursor to both authorized catalogue branches with a bounded lookahead", async () => {
	const f = fixture();
	const repo = new ConnectorRepository(f.pool);
	await repo.candidates("project", true, "rare 100%_clip", "opaque-last");
	const query = f.queries.at(-1);
	expect(query?.values).toEqual(["project", true, "rare 100%_clip", "opaque-last"]);
	expect(query?.sql).toContain("strpos(lower(description),lower($3))");
	expect(query?.sql).toContain("LIMIT 51");
	expect(query?.sql).toContain('asset_id COLLATE "C">$4');
	expect(query?.sql).toContain("d.project_id=$1");
	expect(query?.sql).toContain("c.media_id IS NULL");
	await repo.candidates("project", false, "*");
	expect(f.queries.at(-1)?.values).toEqual(["project", false, "*", null]);
	await expect(repo.candidates("project", false, " ")).rejects.toThrow("Invalid search");
});

it("returns fifty matches and a continuation instead of permanently clipping later assets", async () => {
	const all = Array.from({ length: 121 }, (_, index) => ({
		asset_id: `asset-${String(index).padStart(3, "0")}`,
		description: "matching camera",
	}));
	const query: Queryable["query"] = async <T extends Row>(_sql: string, values: unknown[] = []) => ({
		rows: all
			.filter((row) => values[3] === null || row.asset_id > String(values[3]))
			.slice(0, 51) as unknown as T[],
		rowCount: 51,
	});
	const repo = new ConnectorRepository({ query } as Pool);
	const first = await repo.candidates("project", true, "matching");
	const second = await repo.candidates("project", true, "matching", first.nextCursor);
	const third = await repo.candidates("project", true, "matching", second.nextCursor);
	expect([first.items.length, second.items.length, third.items.length]).toEqual([50, 50, 21]);
	expect(third.nextCursor).toBeUndefined();
	expect(new Set([...first.items, ...second.items, ...third.items].map((item) => item.assetId)).size).toBe(
		121,
	);
});
