import { expect, it } from "vitest";
import { EditorActivitySchema } from "../../../../shared/operations/editor.ts";
import { activitySteps } from "../../../web/src/components/editor/activity.ts";
import { publicActivity } from "./public-activity.ts";

const event = {
	id: "1",
	created_at: new Date(0),
	type: "request.progress",
	tool: "media.inspect",
	call_id: "call-1",
	activity_state: "running",
	fence: "1",
};
const publish = { ...event, tool: "video.publish" };
const published = { id: "5", created_at: new Date(1000), type: "revision.published" };
const reload = (rows: Parameters<typeof publicActivity>[0], job: Parameters<typeof publicActivity>[1]) =>
	EditorActivitySchema.parse(
		JSON.parse(JSON.stringify({ startedAt: new Date(0).toISOString(), events: publicActivity(rows, job) })),
	).events;

it("preserves observed start and terminal times through projection, reload and grouping", () => {
	for (const state of ["success", "error", "cancelled"]) {
		const rows = [
			{ ...event, status: "private", args: { token: "private" }, reasoning: "private" },
			{ ...event, id: "2", created_at: new Date(1000), activity_state: state, result: "private" },
			{ ...event, id: "3", tool: "unknown.secret" },
		];
		const events = reload(rows, { state: "completed", fence: "1" });
		expect(events.map(({ id, at, state }) => [id, at, state])).toEqual([
			["1", new Date(0).toISOString(), "running"],
			["2", new Date(1000).toISOString(), state],
		]);
		const steps = activitySteps(events, "published");
		expect(steps[0]?.state).toBe(state);
		expect(steps[0]?.updates).toEqual(events);
		expect(JSON.stringify(events)).not.toContain("private");
	}
});
it("closes snapshot-only cancellation, failure and takeover without inventing terminal history", () => {
	for (const [state, fence, expected] of [
		["cancelled", "2", "cancelled"],
		["failed", "1", "error"],
		["running", "2", "cancelled"],
		["completed", "1", "cancelled"],
	]) {
		const events = reload([event], { state, fence });
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			state: "running",
			currentState: expected,
			at: new Date(0).toISOString(),
		});
		const step = activitySteps(events, "working")[0];
		expect(step?.state).toBe(expected);
		expect(step?.updates).toHaveLength(1);
		expect(step?.updates[0]).toMatchObject({ state: "running", at: new Date(0).toISOString() });
	}
});
it("keeps concurrent calls separate while preserving their observed history", () => {
	const events = reload(
		[
			event,
			{ ...event, id: "2", call_id: "other" },
			{ ...event, id: "3", created_at: new Date(1000), activity_state: "error" },
		],
		{ state: "running", fence: "1" },
	);
	const steps = activitySteps(events, "working");
	expect(steps.map((step) => [step.callId, step.state, step.updates.length])).toEqual([
		["call-1", "error", 2],
		["other", "running", 1],
	]);
});
it("derives publication success at the atomic publication event time", () => {
	const events = reload([publish, published], { state: "completed", fence: "1" });
	const step = activitySteps(events, "published")[0];
	expect(step?.state).toBe("success");
	expect(step?.updates.map(({ at, state }) => [at, state])).toEqual([
		[new Date(0).toISOString(), "running"],
		[new Date(1000).toISOString(), "success"],
	]);
	expect(events.at(-1)?.label).toBe("New cut ready for review");
});
it("never promotes failed, cancelled, superseded or unproven publication attempts", () => {
	for (const rows of [[publish], [published, publish], [{ ...publish, fence: undefined }, published]]) {
		expect(
			activitySteps(reload(rows, { state: "completed", fence: "1" }), "published").find((step) => step.callId)
				?.state,
		).toBe("cancelled");
	}
	for (const state of ["failed", "cancelled"]) {
		expect(activitySteps(reload([publish, published], { state, fence: "1" }), "working")[0]?.state).toBe(
			state === "failed" ? "error" : "cancelled",
		);
	}
	for (const state of ["error", "cancelled"]) {
		expect(
			activitySteps(
				reload([publish, { ...publish, id: "2", activity_state: state }, published], {
					state: "completed",
					fence: "1",
				}),
				"published",
			)[0]?.state,
		).toBe(state);
	}
	const steps = activitySteps(
		reload([publish, { ...publish, id: "2", call_id: "retry", fence: "2" }, published], {
			state: "completed",
			fence: "2",
		}),
		"published",
	);
	expect(steps.slice(0, 2).map((step) => step.state)).toEqual(["cancelled", "success"]);
	expect(
		activitySteps(reload([event, published], { state: "completed", fence: "1" }), "published")[0]?.state,
	).toBe("cancelled");
});
