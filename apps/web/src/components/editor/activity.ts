import type { z } from "zod";
import type {
	EditorActivity,
	EditorJobSchema,
	EditorMessageSchema,
} from "../../../../../shared/operations/editor.ts";

type EditorJob = z.infer<typeof EditorJobSchema>;
type EditorMessage = z.infer<typeof EditorMessageSchema>;

export function activeJob(job?: EditorJob | null) {
	return (
		!!job && ["queued", "working", "searching", "inspecting", "downloading", "rendering"].includes(job.state)
	);
}

export function messageJobId(message: EditorMessage, jobs: EditorJob[]) {
	if (!message.agent || message.action === "discussion") return undefined;
	if (message.jobId) return message.jobId;
	if (!message.requestId) return undefined;
	return jobs.find((job) => job.requestId === message.requestId)?.id;
}

export type ActivityStep = EditorActivity["events"][number] & {
	updates: EditorActivity["events"];
};

/** Only public lifecycle fields enter this presentation model. */
export function activitySteps(events: EditorActivity["events"], jobState: EditorJob["state"]) {
	const steps: ActivityStep[] = [];
	const calls = new Map<string, ActivityStep>();
	for (const event of events) {
		const update = {
			id: event.id,
			at: event.at,
			label: event.label,
			tool: event.tool,
			state: event.state,
			callId: event.callId,
		};
		const previous = event.callId ? calls.get(event.callId) : undefined;
		if (previous) {
			previous.label = update.label;
			previous.state = event.currentState ?? update.state ?? previous.state;
			previous.updates.push(update);
		} else {
			const step = { ...update, state: event.currentState ?? update.state, updates: [update] };
			steps.push(step);
			if (event.callId) calls.set(event.callId, step);
		}
	}
	for (const step of steps) {
		if (step.state !== "running") continue;
		if (jobState === "cancelled") step.state = "cancelled";
		if (jobState === "failed") step.state = "error";
	}
	return steps;
}
