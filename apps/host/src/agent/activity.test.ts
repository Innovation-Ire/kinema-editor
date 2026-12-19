import { expect, it } from "vitest";
import type { Pool } from "../db/pool.ts";
import {
	ACTIVITY_LABELS,
	appendAgentProgress,
	createActivityObserver,
	createJobActivityObserver,
	type ToolActivity,
} from "./activity.ts";
import type { AgentRequest } from "./loop.ts";

it("emits a start before work and exactly one matching success after it", async () => {
	const events: ToolActivity[] = [];
	const observe = createActivityObserver(new AbortController().signal, async (event) => {
		events.push(event);
	});
	let finish!: (value: string) => void;
	const operation = new Promise<string>((resolve) => {
		finish = resolve;
	});
	const observed = observe("media.inspect", async () => operation);
	expect(events.map((event) => event.state)).toEqual(["running"]);
	finish("private result");
	expect(await observed).toBe("private result");
	expect(events.map((event) => event.state)).toEqual(["running", "success"]);
	expect(events[1]?.callId).toBe(events[0]?.callId);
	expect(JSON.stringify(events)).not.toContain("private result");
});

it("keeps concurrent and repeated calls distinct", async () => {
	const events: ToolActivity[] = [];
	const observe = createActivityObserver(new AbortController().signal, async (event) => {
		events.push(event);
	});
	await Promise.all([1, 2, 3].map((number) => observe("model.turn", async () => number)));
	const ids = events.filter((event) => event.state === "running").map((event) => event.callId);
	expect(new Set(ids).size).toBe(3);
	for (const id of ids)
		expect(events.filter((event) => event.callId === id).map((event) => event.state)).toEqual([
			"running",
			"success",
		]);
});

it("preserves operation failures and emits no raw failure detail", async () => {
	const events: ToolActivity[] = [];
	const observe = createActivityObserver(new AbortController().signal, async (event) => {
		events.push(event);
		if (event.state === "error") throw new Error("Lease no longer active");
	});
	const failure = new Error("private credential");
	await expect(
		observe("music.import", async () => {
			throw failure;
		}),
	).rejects.toBe(failure);
	expect(events.map((event) => event.state)).toEqual(["running", "error"]);
	expect(JSON.stringify(events)).not.toContain(failure.message);
});

it("marks late completion cancelled without affecting another run", async () => {
	const controller = new AbortController();
	const cancelled: ToolActivity[] = [];
	const independent: ToolActivity[] = [];
	const left = createActivityObserver(controller.signal, async (event) => {
		cancelled.push(event);
	});
	const right = createActivityObserver(new AbortController().signal, async (event) => {
		independent.push(event);
	});
	const failure = new Error("private abort reason");
	const results = await Promise.allSettled([
		left("model.turn", async () => {
			controller.abort(failure);
			return "late response";
		}),
		right("model.turn", async () => "other response"),
	]);
	expect(results[0]).toEqual({ status: "rejected", reason: failure });
	expect(results[1]).toEqual({ status: "fulfilled", value: "other response" });
	expect(cancelled.map((event) => event.state)).toEqual(["running", "cancelled"]);
	expect(independent.map((event) => event.state)).toEqual(["running", "success"]);
	expect(JSON.stringify(cancelled)).not.toContain("private abort reason");
});

it("never starts unobservable or already-cancelled work", async () => {
	let calls = 0;
	const operation = async () => {
		calls++;
	};
	const controller = new AbortController();
	const observe = createActivityObserver(controller.signal, async () => {
		throw new Error("Access revoked");
	});
	await expect(observe("media.search", operation)).rejects.toThrow("Access revoked");
	controller.abort();
	await expect(observe("media.search", operation)).rejects.toThrow();
	expect(calls).toBe(0);
});

const request: AgentRequest = {
	id: "request",
	projectId: "project",
	requesterId: "owner",
	action: "ask",
	brief: "private brief",
	context: "private context",
	expectedRevisionId: "revision",
};
const lease = { id: "job", workerId: "worker", fence: "2" };
function database() {
	const state = { active: true, access: true, changed: false, action: "ask" };
	const queries: { sql: string; values: unknown[] }[] = [];
	const events: Record<string, unknown>[] = [];
	const pool = {
		async query(sql: string, values: unknown[] = []) {
			queries.push({ sql, values });
			if (sql.includes("INSERT INTO host_events")) {
				events.push(JSON.parse(String(values[2])));
				return { rows: [], rowCount: 1 };
			}
			if (sql.includes("FROM host_jobs"))
				return { rows: state.active ? [{ request_id: request.id }] : [], rowCount: 1 };
			if (sql.includes("FROM host_requests"))
				return {
					rows: [
						{
							project_id: request.projectId,
							requester_id: state.changed ? "different" : request.requesterId,
							action: state.action,
						},
					],
					rowCount: 1,
				};
			return { rows: state.access ? [{ id: "authorized" }] : [], rowCount: 1 };
		},
		async connect() {
			return { query: pool.query, release() {} };
		},
	};
	return { pool: pool as unknown as Pool, state, queries, events };
}

it("persists only the public envelope with lease and request correlation in one authorized transaction", async () => {
	const db = database();
	await appendAgentProgress(db.pool, lease, request, { status: "Reviewing request" });
	expect(db.events).toEqual([
		{ requestId: "request", jobId: "job", fence: "2", status: "Reviewing request" },
	]);
	expect(db.queries[0]?.sql).toBe("BEGIN");
	const lock = db.queries.find((query) => query.sql.includes("FROM host_jobs"));
	expect(lock?.values).toEqual(["job", "worker", "2"]);
	for (const condition of [
		"worker_id=$2",
		"fence=$3",
		"state='running'",
		"NOT cancel_requested",
		"lease_until>clock_timestamp()",
		"FOR UPDATE",
	])
		expect(lock?.sql).toContain(condition);
	expect(db.queries.at(-1)?.sql).toBe("COMMIT");
	expect(JSON.stringify(db.events)).not.toContain("private");
});

it("does not append for cancelled/replaced leases, revoked access or changed request identity", async () => {
	for (const failure of ["active", "access", "changed"] as const) {
		const db = database();
		db.state[failure] = failure === "changed";
		await expect(
			appendAgentProgress(db.pool, lease, request, { status: "Reviewing request" }),
		).rejects.toThrow();
		expect(db.events).toEqual([]);
		expect(db.queries.at(-1)?.sql).toBe("ROLLBACK");
	}
});

it("exports safe renderer labels and a fenced runner observer for export jobs", async () => {
	const db = database();
	db.state.action = "export";
	const observe = createJobActivityObserver(
		{ pool: db.pool },
		lease,
		{ ...request, action: "export" },
		new AbortController().signal,
	);
	expect(await observe("ffmpeg", async () => "private artifact path")).toBe("private artifact path");
	expect(db.events.map((event) => event.state)).toEqual(["running", "success"]);
	expect(db.events[0]).toMatchObject({
		tool: "ffmpeg",
		label: ACTIVITY_LABELS.ffmpeg,
		fence: "2",
		jobId: "job",
	});
	expect(JSON.stringify(db.events)).not.toContain("private artifact path");
});
