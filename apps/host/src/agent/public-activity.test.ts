import { expect, it } from "vitest";
import { publicActivity } from "./public-activity.ts";

const event = {
	id: "1",
	created_at: new Date(0),
	type: "request.progress",
	tool: "media.search",
	call_id: "call-1",
	activity_state: "running",
	fence: "1",
};
it("projects only fixed public labels and folds each call lifecycle", () => {
	const rows = [
		{ ...event, status: "secret /private/file", args: { token: "private" }, reasoning: "hidden" },
		{ ...event, id: "2", activity_state: "success", result: "private transcript" },
		{ ...event, id: "3", call_id: "call-2", tool: "unknown.secret" },
	];
	expect(publicActivity(rows, { state: "running", fence: "1" })).toEqual([
		{
			id: "1",
			at: new Date(0).toISOString(),
			label: "Searching project footage",
			tool: "media.search",
			callId: "call-1",
			state: "success",
		},
	]);
});
it("does not leave cancelled, failed or recovered attempts running", () => {
	for (const [state, fence, expected] of [
		["cancelled", "2", "cancelled"],
		["failed", "1", "error"],
		["running", "2", "cancelled"],
		["completed", "1", "cancelled"],
	])
		expect(publicActivity([event], { state, fence })[0]?.state).toBe(expected);
	expect(
		publicActivity([event, { ...event, id: "2", activity_state: "success" }], {
			state: "failed",
			fence: "1",
		})[0]?.state,
	).toBe("success");
});
it("keeps separate concurrent calls and safe lifecycle outcomes", () => {
	const rows = [
		event,
		{ ...event, id: "2", call_id: "call-2" },
		{ ...event, id: "3", activity_state: "error" },
		{ id: "4", created_at: new Date(0), type: "request.cancelled", status: "secret" },
	];
	expect(publicActivity(rows, { state: "running", fence: "1" }).map((e) => [e.callId, e.state])).toEqual([
		["call-1", "error"],
		["call-2", "running"],
		[undefined, undefined],
	]);
});

const publish = { ...event, tool: "video.publish" };
const published = { id: "5", created_at: new Date(1), type: "revision.published" };
it("completes publication from its atomic event rather than job completion alone", () => {
	expect(publicActivity([publish], { state: "completed", fence: "1" })[0]?.state).toBe("cancelled");
	const result = publicActivity([publish, published], { state: "completed", fence: "1" });
	expect(result[0]).toMatchObject({ callId: "call-1", tool: "video.publish", state: "success" });
	expect(result[1]?.label).toBe("New cut ready for review");
	// Another request's separate snapshot cannot inherit the publication event.
	expect(publicActivity([publish], { state: "completed", fence: "1" })[0]?.state).toBe("cancelled");
});
it("does not promote cancelled, failed or superseded publication attempts", () => {
	for (const state of ["cancelled", "failed"])
		expect(publicActivity([publish, published], { state, fence: "1" })[0]?.state).toBe(
			state === "failed" ? "error" : "cancelled",
		);
	for (const state of ["error", "cancelled"])
		expect(
			publicActivity([publish, { ...publish, id: "2", activity_state: state }, published], {
				state: "completed",
				fence: "1",
			})[0]?.state,
		).toBe(state);
	const result = publicActivity([publish, { ...publish, id: "2", call_id: "retry", fence: "2" }, published], {
		state: "completed",
		fence: "2",
	});
	expect(result[0]?.state).toBe("cancelled");
	expect(result[1]?.state).toBe("success");
});
it("requires a matching fence and a subsequent publication event, without completing other tools", () => {
	const job = { state: "completed", fence: "1" };
	expect(publicActivity([published, publish], job)[1]?.state).toBe("cancelled");
	expect(publicActivity([{ ...publish, fence: undefined }, published], job)[0]?.state).toBe("cancelled");
	expect(publicActivity([event, published], job)[0]?.state).toBe("cancelled");
});
