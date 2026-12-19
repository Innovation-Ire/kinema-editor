import type { Row } from "../db/pool.ts";

const stages: Record<string, string> = {
	"request.queued": "Request received — queued",
	"request.working": "Reviewing request",
	"request.rendering": "Preparing a reviewable cut",
	"request.cancelled": "Cancelled — the previous cut is unchanged",
	"request.failed": "Request failed — the previous cut is unchanged",
	"request.awaiting_clarification": "Waiting for your input",
	"request.completed": "Complete",
	"revision.published": "New cut ready for review",
};
const tools: Record<string, string> = {
	model: "Reviewing the request and available evidence",
	"model.turn": "Preparing a response",
	"media.search": "Searching project footage",
	"media.inspect": "Inspecting footage",
	"media.import": "Preparing selected footage",
	"media.materialize": "Preparing selected footage",
	"media.resolve": "Loading project media",
	"drive.download": "Downloading approved footage",
	"timeline.frame": "Inspecting a timeline frame",
	"timeline.overview": "Inspecting timeline shots",
	"timeline.validate": "Validating the proposed edit",
	"timeline.propose": "Validating the proposed edit",
	"graphics.preview": "Previewing graphics",
	"graphics.program": "Generating a response",
	"graphics.render": "Rendering graphics",
	"music.search": "Finding CC0 music candidates",
	"music.import": "Importing selected CC0 music",
	"timeline.insert": "Adding selected clips",
	"timeline.remove": "Removing clips",
	"timeline.gain": "Adjusting audio",
	"timeline.trim": "Trimming clips",
	"timeline.move": "Moving clips",
	"timeline.split": "Splitting clips",
	"timeline.graphics": "Updating graphics",
	"timeline.restore": "Restoring a revision",
	"video.publish": "Publishing the reviewable cut",
	ffmpeg: "Rendering and checking video",
};
type State = "running" | "success" | "error" | "cancelled";
type Activity = {
	id: string;
	at: string;
	label: string;
	tool: string | null;
	callId?: string;
	state?: State;
	currentState?: "error" | "cancelled";
};
const iso = (value: unknown) => (value instanceof Date ? value.toISOString() : String(value));

/** Rows belong to one request from the authorized job snapshot; only fixed public labels leave it. */
export function publicActivity(rows: Row[], job: Row): Activity[] {
	const events: Activity[] = [];
	const calls = new Map<string, Activity>();
	const publishing = new Set<string>();
	for (const row of rows) {
		const tool = typeof row.tool === "string" && Object.hasOwn(tools, row.tool) ? row.tool : null;
		const label =
			row.type === "request.progress"
				? tool && tools[tool]
				: Object.hasOwn(stages, String(row.type))
					? stages[String(row.type)]
					: undefined;
		if (!label) continue;
		if (row.type === "revision.published" && job.state === "completed") {
			// The atomic publication event completes only this attempt's pending publish calls.
			for (const callId of publishing) {
				const call = calls.get(callId);
				if (call) {
					const completed = {
						...call,
						id: String(row.id),
						at: iso(row.created_at),
						state: "success" as const,
					};
					events.push(completed);
					calls.set(callId, completed);
				}
			}
			publishing.clear();
		}
		const event: Activity = { id: String(row.id), at: iso(row.created_at), label, tool };
		if (typeof row.call_id === "string" && /^[a-zA-Z0-9:-]{1,100}$/.test(row.call_id) && tool) {
			const state = row.activity_state;
			if (!["running", "success", "error", "cancelled"].includes(String(state))) continue;
			if (tool === "video.publish") {
				if (state === "running" && row.fence != null && String(row.fence) === String(job.fence))
					publishing.add(row.call_id);
				else publishing.delete(row.call_id);
			}
			event.callId = row.call_id;
			event.state = state as State;
			calls.set(row.call_id, event);
		}
		events.push(event);
	}
	// Snapshot-only closure has no observed terminal timestamp; keep it separate from history.
	for (const [callId, call] of calls) {
		if (call.state !== "running") continue;
		const source = rows.findLast((row) => row.call_id === callId);
		if (job.state === "failed") call.currentState = "error";
		else if (
			["cancelled", "completed", "awaiting_clarification"].includes(String(job.state)) ||
			(source?.fence != null && String(source.fence) !== String(job.fence))
		)
			call.currentState = "cancelled";
	}
	return events;
}
