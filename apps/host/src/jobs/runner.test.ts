import { expect, it } from "vitest";
import { fixture } from "../../../../shared/editor/test-fixtures.ts";
import type { Row } from "../db/pool.ts";
import { HostError, type HostRepository, type Lease } from "../db/repository.ts";
import { JobRunner, type RunnerOptions } from "./runner.ts";

function setup(
	mode: "success" | "render-error" | "publish-error" | "cancel" | "revoke" | "takeover" = "success",
	kind: "edit" | "export" = "edit",
	identity = { requestId: "request", jobId: "job", projectId: "project" },
) {
	const document = { ...fixture(), clips: [] };
	const request = {
		id: identity.requestId,
		project_id: identity.projectId,
		requester_id: "owner",
		action: kind,
	};
	const lease = { id: identity.jobId, workerId: "worker", fence: "1" };
	const events: Row[] = [];
	const finishes: string[] = [];
	let state = "running";
	let currentFence = lease.fence;
	let reply = "Acknowledged";
	let authorized = true;
	let published = 0;
	let writesAfterCompletion = 0;
	let lateStage: (() => Promise<void>) | undefined;
	const pool = {
		async query(sql: string, values: unknown[] = []) {
			if (sql.includes("FROM host_jobs")) {
				if (state === "completed") writesAfterCompletion++;
				return {
					rows:
						state === "running" &&
						values[0] === lease.id &&
						values[1] === lease.workerId &&
						values[2] === currentFence
							? [{ request_id: request.id }]
							: [],
					rowCount: 1,
				};
			}
			if (sql.includes("FROM host_requests")) return { rows: [request], rowCount: 1 };
			if (sql.includes("FROM host_sequences"))
				return { rows: [{ id: "sequence", name: "Cut" }], rowCount: 1 };
			if (sql.includes("FROM host_revisions"))
				return { rows: [{ id: "revision", snapshot: document }], rowCount: 1 };
			if (sql.includes("FROM host_media")) return { rows: [], rowCount: 0 };
			if (sql.includes("INSERT INTO host_events")) events.push(JSON.parse(String(values[2])));
			return { rows: authorized ? [{ id: "authorized" }] : [], rowCount: 1 };
		},
		async connect() {
			return { query: pool.query, release() {} };
		},
	};
	const repository = {
		pool,
		async authorizeTool() {
			return request;
		},
		async heartbeat() {},
		async recordArtifact() {
			return { id: "artifact" };
		},
		async publish() {
			if (mode === "publish-error") throw new Error("private publication detail");
			published++;
			state = "completed";
		},
		async finish(attempt: Lease, status: string) {
			if (state !== "running" || attempt.fence !== currentFence)
				throw new HostError("lease_lost", "Inactive lease");
			finishes.push(status);
			reply = status;
			state = status;
		},
	} as unknown as HostRepository;
	const renderer = {
		async render(
			_context: unknown,
			_input: unknown,
			options: { onStage: (status: string, tool: string) => Promise<void> },
		) {
			expect(events.some((event) => event.tool === "ffmpeg" && event.state === "running")).toBe(true);
			lateStage = () => options.onStage("private callback text", "ffmpeg");
			await lateStage();
			if (mode === "render-error") throw new Error("private render detail");
			if (mode === "cancel") {
				state = "cancelled";
				reply = "This request was cancelled.";
			}
			if (mode === "takeover") {
				currentFence = "2";
				reply = "Replacement worker owns this request.";
			}
			if (mode === "revoke") authorized = false;
			return { path: "/private/artifact", fingerprint: "fingerprint", bytes: 10, validation: {} };
		},
	} as unknown as RunnerOptions["renderer"];
	const runner = new JobRunner({
		repository,
		renderer,
		media: {} as RunnerOptions["media"],
		agent: async () => {
			throw new Error("Recovery must reuse the saved candidate");
		},
	});
	return {
		run: () =>
			runner.execute({
				request,
				lease,
				kind,
				sequence_id: "sequence",
				profile: { initialDocument: document, format: "mp4" },
			}),
		events,
		finishes,
		lateStage: () => lateStage?.(),
		published: () => published,
		writesAfterCompletion: () => writesAfterCompletion,
		reply: () => reply,
	};
}

it("observes real rendering and starts publication without a post-commit lease write", async () => {
	const f = setup();
	await f.run();
	expect(
		f.events.filter((event) => event.tool === "ffmpeg" && event.callId).map((event) => event.state),
	).toEqual(["running", "success"]);
	expect(f.events.filter((event) => event.tool === "video.publish").map((event) => event.state)).toEqual([
		"running",
	]);
	expect(f.published()).toBe(1);
	expect(f.finishes).toEqual([]);
	expect(f.writesAfterCompletion()).toBe(0);
	for (const event of f.events)
		expect(event).toMatchObject({ requestId: "request", jobId: "job", fence: "1" });
	expect(JSON.stringify(f.events)).not.toContain("private");
	const count = f.events.length;
	await expect(f.lateStage()).rejects.toMatchObject({ code: "lease_lost" });
	expect(f.events).toHaveLength(count);
});

it("reports safe rendering and publication failures", async () => {
	for (const [mode, tool] of [
		["render-error", "ffmpeg"],
		["publish-error", "video.publish"],
	] as const) {
		const f = setup(mode);
		await f.run();
		expect(
			f.events.filter((event) => event.tool === tool && event.callId).map((event) => event.state),
		).toEqual(["running", "error"]);
		expect(f.finishes).toEqual(["failed"]);
		expect(f.published()).toBe(0);
		expect(JSON.stringify(f.events)).not.toContain("private");
	}
});

it("does not append success or publish after cancellation or authorization loss", async () => {
	for (const mode of ["cancel", "revoke"] as const) {
		const f = setup(mode);
		await f.run();
		expect(
			f.events.filter((event) => event.tool === "ffmpeg" && event.callId).map((event) => event.state),
		).toEqual(["running"]);
		expect(f.events.some((event) => event.tool === "video.publish")).toBe(false);
		expect(f.published()).toBe(0);
	}
});

it("finishes MP4 export only after the render lifecycle succeeds", async () => {
	const f = setup("success", "export");
	await f.run();
	expect(
		f.events.filter((event) => event.tool === "ffmpeg" && event.callId).map((event) => event.state),
	).toEqual(["running", "success"]);
	expect(f.finishes).toEqual(["completed"]);
	expect(f.published()).toBe(0);
	expect(f.writesAfterCompletion()).toBe(0);
});

it("rejects stale render callbacks and terminal replies after cancellation or takeover", async () => {
	for (const mode of ["cancel", "takeover"] as const) {
		const f = setup(mode);
		await f.run();
		const events = structuredClone(f.events);
		const reply = f.reply();
		await expect(f.lateStage()).rejects.toMatchObject({ code: "lease_lost" });
		expect(f.events).toEqual(events);
		expect(f.finishes).toEqual([]);
		expect(f.reply()).toBe(reply);
		expect(reply).toBe(
			mode === "cancel" ? "This request was cancelled." : "Replacement worker owns this request.",
		);
		expect(f.published()).toBe(0);
	}
});

it("isolates concurrent render lifecycles when one request is cancelled", async () => {
	const cancelled = setup("cancel");
	const active = setup("success", "edit", {
		requestId: "other-request",
		jobId: "other-job",
		projectId: "other-project",
	});
	await Promise.all([cancelled.run(), active.run()]);
	for (const event of cancelled.events)
		expect(event).toMatchObject({ requestId: "request", jobId: "job", fence: "1" });
	for (const event of active.events)
		expect(event).toMatchObject({ requestId: "other-request", jobId: "other-job", fence: "1" });
	const ids = new Set(cancelled.events.filter((event) => event.callId).map((event) => event.callId));
	for (const event of active.events.filter((event) => event.callId))
		expect(ids.has(event.callId)).toBe(false);
	expect(cancelled.finishes).toEqual([]);
	expect(cancelled.reply()).toBe("This request was cancelled.");
	expect(active.published()).toBe(1);
	expect(
		active.events.filter((event) => event.tool === "ffmpeg" && event.callId).map((event) => event.state),
	).toEqual(["running", "success"]);
});
