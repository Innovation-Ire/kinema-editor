import { describe, expect, it } from "vitest";
import { EditorActivitySchema, EditorMessageSchema } from "../../../../../shared/operations/editor.ts";
import type { EditorJob, EditorMessage } from "../../lib/queries/editor.ts";
import { activeJob, activitySteps, messageJobId } from "./activity.ts";

const job = (id: string, requestId: string, state: EditorJob["state"] = "working"): EditorJob => ({
	id,
	requestId,
	state,
	revisionId: "revision",
	progress: null,
	message: null,
	canCancel: state === "working",
	canRetry: state === "failed",
});
const message: EditorMessage = {
	id: "reply",
	author: "Kinema Agent",
	agent: true,
	text: "I’m checking the cut without changing it.",
	createdAt: "2026-01-01T00:00:00Z",
	action: "ask",
	revisionId: "revision",
	requestId: "request-a",
};
const event = (id: string, callId: string, state: "running" | "success" | "error") => ({
	id,
	callId,
	state,
	at: "2026-01-01T00:00:01Z",
	label: state === "running" ? "Inspecting the cut" : "Inspection finished",
	tool: "inspect_timeline",
});

describe("inline request activity association", () => {
	it("keeps each reply on its persisted job rather than the latest sequence job", () => {
		const jobs = [job("job-b", "request-b"), job("job-a", "request-a")];
		expect(messageJobId(message, jobs)).toBe("job-a");
		expect(messageJobId({ ...message, requestId: "request-b" }, jobs)).toBe("job-b");
		expect(messageJobId({ ...message, requestId: "missing" }, jobs)).toBeUndefined();
	});
	it("retains explicit run association across reload even when jobs are no longer in the listing", () => {
		const restored = EditorMessageSchema.parse(JSON.parse(JSON.stringify({ ...message, jobId: "job-a" })));
		expect(messageJobId(restored, [])).toBe("job-a");
		expect(messageJobId(restored, [job("job-b", "request-a")])).toBe("job-a");
	});
	it("does not repeat the feed under the human request or ordinary discussion", () => {
		expect(messageJobId({ ...message, agent: false, jobId: "job-a" }, [])).toBeUndefined();
		expect(messageJobId({ ...message, action: "discussion", jobId: "job-a" }, [])).toBeUndefined();
		expect(messageJobId({ ...message, requestId: undefined }, [job("latest", "request-b")])).toBeUndefined();
	});
	it("stops polling only after a genuine terminal or waiting-for-input state", () => {
		for (const state of ["queued", "working", "searching", "inspecting", "downloading", "rendering"] as const)
			expect(activeJob(job("a", "request-a", state))).toBe(true);
		for (const state of ["published", "cancelled", "failed", "awaiting_clarification"] as const)
			expect(activeJob(job("a", "request-a", state))).toBe(false);
		expect(activeJob(null)).toBe(false);
	});
});

describe("public tool lifecycle", () => {
	it("combines a call’s running and success updates without merging another call to the same tool", () => {
		const events = [event("1", "a", "running"), event("2", "b", "running"), event("3", "a", "success")];
		const steps = activitySteps(events, "working");
		expect(steps).toHaveLength(2);
		expect(steps[0]).toMatchObject({
			id: "1",
			callId: "a",
			state: "success",
			updates: [events[0], events[2]],
		});
		expect(steps[1]).toMatchObject({ id: "2", callId: "b", state: "running" });
		expect(events[0]?.state).toBe("running");
	});
	it("never shares call IDs or status between runs", () => {
		const completed = activitySteps([event("1", "same-id", "success")], "published");
		const other = activitySteps([event("2", "same-id", "running")], "working");
		expect(completed[0]?.state).toBe("success");
		expect(other[0]?.state).toBe("running");
	});
	it("shows interrupted calls as cancelled or failed, never successful", () => {
		const events = [event("1", "a", "running"), event("2", "b", "success")];
		expect(activitySteps(events, "cancelled").map((step) => step.state)).toEqual(["cancelled", "success"]);
		expect(activitySteps(events, "failed").map((step) => step.state)).toEqual(["error", "success"]);
	});
	it("accepts legacy public stages and expands only lifecycle fields", () => {
		const old = { id: "old", at: "2026-01-01T00:00:00Z", label: "Queued", tool: null };
		expect(activitySteps([old], "queued")[0]).toMatchObject({ label: "Queued", updates: [old] });
		const input = {
			...event("1", "a", "running"),
			arguments: { token: "private-fixture" },
			reasoning: "private-fixture",
		};
		expect(JSON.stringify(activitySteps([input], "working"))).not.toContain("private-fixture");
	});
	it("rejects raw arguments, results and provider reasoning in the public response contract", () => {
		const base = { startedAt: "2026-01-01T00:00:00Z", events: [event("1", "a", "success")] };
		expect(EditorActivitySchema.safeParse(base).success).toBe(true);
		for (const key of ["arguments", "result", "reasoning", "thinking", "systemPrompt"]) {
			expect(
				EditorActivitySchema.safeParse({ ...base, events: [{ ...base.events[0], [key]: "private-fixture" }] })
					.success,
			).toBe(false);
		}
	});
});
