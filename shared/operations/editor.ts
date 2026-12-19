import { z } from "zod";
import { annotationSchema } from "../annotations.ts";
import { commentSchema } from "../contract.ts";
import { RationalRateSchema, SequenceDocumentSchema } from "../editor/schema.ts";
import type { HttpMethod } from "../operations.ts";

const id = z.string().min(1).max(256);
const frame = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const named = z.object({ id, name: z.string() }).strict();
const nameInput = z.object({ name: z.string().trim().min(1).max(200) }).strict();
export const EditorSourceChoiceSchema = z.object({
	sourceRanges: z
		.array(
			z
				.object({ mediaId: id.max(200), sourceInFrame: frame, sourceOutFrame: frame })
				.refine((v) => v.sourceOutFrame > v.sourceInFrame),
		)
		.min(1)
		.max(1000)
		.optional(),
	selectIds: z.array(id.max(200)).min(1).max(1000).optional(),
	stringoutId: id.max(200).optional(),
});
export const EditorCreateSequenceSchema = EditorSourceChoiceSchema.extend({
	name: nameInput.shape.name,
	idempotencyKey: id.max(200),
	brief: z.string().trim().min(1).max(32000).optional(),
})
	.strict()
	.refine(
		(v) => [v.brief, v.sourceRanges, v.selectIds, v.stringoutId].filter(Boolean).length === 1,
		"Choose a brief, source ranges, selects or a stringout",
	);
const empty = z.object({}).strict();
const ok = z.object({ ok: z.literal(true) }).strict();
export const EditorRangeSchema = z
	.object({
		startFrame: frame,
		endFrame: frame,
		occurrenceId: id.optional(),
	})
	.strict()
	.refine((range) => range.endFrame > range.startFrame, "Range end must follow start");
export const EditorOriginSchema = z
	.object({ commentId: id, videoId: id, parentId: id, revisionId: id })
	.strict();
export const EditorRequestSchema = z
	.object({
		action: z.enum(["discussion", "ask", "edit"]),
		text: z.string().trim().min(1).max(32000),
		expectedRevisionId: id.nullable(),
		range: EditorRangeSchema.optional(),
		origin: EditorOriginSchema.optional(),
		reviewVideoId: id.optional(),
		annotation: annotationSchema.optional(),
		annotationFrame: frame.optional(),
		followUpRequestId: id.optional(),
		idempotencyKey: id,
	})
	.strict();
export const EditorRevisionSchema = z
	.object({
		id,
		name: z.string(),
		parentId: id.nullable(),
		createdAt: z.string(),
		durationFrames: frame,
		frameRate: RationalRateSchema,
		width: frame.positive(),
		height: frame.positive(),
		videoId: id.nullable(),
		previewUrl: z.string().nullable(),
		summary: z.string(),
	})
	.strict();
export const EditorActivitySchema = z
	.object({
		startedAt: z.string(),
		events: z
			.array(
				z
					.object({
						id,
						at: z.string(),
						label: z.string().max(120),
						tool: z.string().max(48).nullable().optional(),
						state: z.enum(["running", "success", "error", "cancelled"]).optional(),
						currentState: z.enum(["error", "cancelled"]).optional(),
						callId: id.optional(),
					})
					.strict(),
			)
			.max(400),
	})
	.strict();
export type EditorActivity = z.infer<typeof EditorActivitySchema>;
export const EditorJobSchema = z
	.object({
		id,
		requestId: id.nullable(),
		revisionId: z.union([id, z.literal("")]),
		state: z.enum([
			"queued",
			"working",
			"searching",
			"inspecting",
			"downloading",
			"rendering",
			"awaiting_clarification",
			"published",
			"cancelled",
			"failed",
		]),
		progress: z.number().finite().nullable(),
		message: z.string().nullable(),
		canCancel: z.boolean(),
		canRetry: z.boolean(),
		artifactUrl: z.string().optional(),
		resultRevisionId: id.optional(),
	})
	.strict();
export const EditorMessageSchema = z
	.object({
		id,
		author: z.string(),
		agent: z.boolean(),
		text: z.string(),
		createdAt: z.string(),
		action: z.enum(["discussion", "ask", "edit"]),
		revisionId: z.union([id, z.literal("")]),
		requestId: id.optional(),
		jobId: id.optional(),
		resultRevisionId: id.optional(),
		range: EditorRangeSchema.optional(),
		origin: EditorOriginSchema.optional(),
	})
	.strict();
export const EditorDriveSchema = z
	.object({
		status: z.enum(["disconnected", "connected", "paused", "expired"]),
		folderId: id.nullable(),
		folderName: z.string().nullable(),
		includeDescendants: z.boolean(),
		autonomousSourcing: z.boolean(),
		lastScanAt: z.string().nullable(),
		cacheBytes: frame,
		maxDownloadBytes: frame,
		maxCacheBytes: frame,
		scope: z.string(),
	})
	.strict();
export const EditorModelSchema = z
	.object({
		status: z.enum(["disconnected", "connected", "expired", "limited"]),
		model: z.string().nullable(),
		reasoning: z.string().nullable(),
		verifiedAt: z.string().nullable(),
		backgroundAuthorized: z.boolean(),
		message: z.string().nullable(),
	})
	.strict();
export const EditorReviewSchema = z
	.object({
		sequenceId: id,
		revisionId: id,
		currentVideoId: id,
		durationFrames: frame.positive(),
		frameRate: RationalRateSchema,
		job: EditorJobSchema.nullable(),
		model: EditorModelSchema,
	})
	.strict();
export type EditorReview = z.infer<typeof EditorReviewSchema>;
export const EditorSequenceSchema = z
	.object({
		id,
		projectId: id,
		name: z.string(),
		currentRevisionId: id.nullable(),
		revisions: z.array(EditorRevisionSchema),
		messages: z.array(EditorMessageSchema),
		jobs: z.array(EditorJobSchema),
		comments: z.array(commentSchema),
		drive: EditorDriveSchema,
		model: EditorModelSchema,
	})
	.strict();
const exportSelection = z.object({ revisionId: id, format: z.enum(["mp4", "otio", "portable"]) }).strict();
export const EditorPreflightSchema = z
	.object({
		id,
		...exportSelection.shape,
		totalBytes: frame.nullable(),
		blockers: z.array(z.string()),
		warnings: z.array(z.object({ id, message: z.string(), requiresAcceptance: z.boolean() }).strict()),
		compatibility: z.array(z.string()),
	})
	.strict();
export const EditorExportSchema = exportSelection
	.extend({
		preflightId: id,
		fullOriginalConsent: z.boolean(),
		acceptedWarnings: z.array(id).max(1000),
		idempotencyKey: id,
	})
	.refine(
		(input) => input.format !== "portable" || input.fullOriginalConsent,
		"Portable export requires full-original consent",
	);

export type EditorPermission = "read" | "ask" | "edit" | "export" | "download";
export type EditorResource = "project" | "sequence" | "job";
export type EditorOperation = {
	id: string;
	method: HttpMethod;
	path: string;
	mcp: false;
	summary: string;
	description: string;
	authorization: { resource?: EditorResource; permission: EditorPermission | "request"; owner: boolean };
	params?: z.ZodObject;
	body?: z.ZodType;
	response: z.ZodType;
	status: 200 | 201 | 202;
	alternateStatus?: 201;
};
const scoped = (resource: EditorResource, permission: EditorPermission | "request", owner = false) => ({
	resource,
	permission,
	owner,
});
const operation = (op: Omit<EditorOperation, "mcp" | "params">): EditorOperation => ({
	...op,
	mcp: false,
	...(op.path.includes(":id") ? { params: z.object({ id }).strict() } : {}),
});

/** Host-only routes, relative to /api. Never append these to the cloud OPERATIONS/MCP registry. */
export const EDITOR_OPERATIONS: readonly EditorOperation[] = [
	operation({
		id: "editor.list_projects",
		method: "GET",
		path: "/editor/projects",
		authorization: { permission: "read", owner: false },
		summary: "List accessible projects",
		description: "Filter projects and their sequence names to the current authenticated host identity.",
		status: 200,
		response: z.object({ projects: z.array(named.extend({ sequences: z.array(named) })) }).strict(),
	}),
	operation({
		id: "editor.create_project",
		method: "POST",
		path: "/editor/projects",
		authorization: { permission: "edit", owner: true },
		summary: "Create a project",
		description: "Only the authenticated host owner may create a project in the personal workspace.",
		body: nameInput,
		status: 201,
		response: named,
	}),
	operation({
		id: "editor.create_sequence",
		method: "POST",
		path: "/editor/projects/:id/sequences",
		authorization: scoped("project", "edit", true),
		summary: "Create a sequence",
		description:
			"Create a sequence from selected media or queue Kinema Agent to assemble local sources from a brief.",
		body: EditorCreateSequenceSchema,
		status: 201,
		response: z.object({ id, job: EditorJobSchema.optional() }).strict(),
	}),
	operation({
		id: "editor.get_sequence",
		method: "GET",
		path: "/editor/sequences/:id",
		authorization: scoped("sequence", "read"),
		summary: "Read a sequence",
		description:
			"Read immutable revision history, current preview, discussion and jobs without exposing private candidates or host credentials.",
		status: 200,
		response: EditorSequenceSchema,
	}),
	operation({
		id: "editor.review",
		method: "GET",
		path: "/editor/projects/:id/review",
		authorization: scoped("project", "read"),
		summary: "Find a cut in the video comments panel",
		description:
			"Resolve the video query parameter to its published revision, latest video and most recent agent job for this review.",
		status: 200,
		response: EditorReviewSchema.nullable(),
	}),
	operation({
		id: "editor.get_timeline",
		method: "GET",
		path: "/editor/sequences/:id/timeline",
		authorization: scoped("sequence", "read"),
		summary: "Read the sequence timeline",
		description:
			"Read the current track and clip placements, or specify a saved revision from this sequence using the revision query parameter.",
		status: 200,
		response: z.object({ revisionId: id, document: SequenceDocumentSchema }).strict(),
	}),
	operation({
		id: "editor.compare",
		method: "POST",
		path: "/editor/sequences/:id/compare",
		authorization: scoped("sequence", "read"),
		summary: "Compare saved revisions",
		description:
			"Both revision IDs must belong to this authorized sequence; comparison never changes its head.",
		body: z.object({ fromRevisionId: id, toRevisionId: id }).strict(),
		status: 200,
		response: z.object({ fromRevisionId: id, toRevisionId: id, changes: z.array(z.string()) }).strict(),
	}),
	operation({
		id: "editor.restore",
		method: "POST",
		path: "/editor/sequences/:id/restore",
		authorization: scoped("sequence", "edit", true),
		summary: "Restore a saved revision",
		description:
			"Queue a new revision from a saved revision in this sequence, checking the expected head and deduplicating the request key.",
		body: z.object({ revisionId: id, expectedRevisionId: id, idempotencyKey: id }).strict(),
		status: 202,
		response: EditorJobSchema,
	}),
	operation({
		id: "editor.request",
		method: "POST",
		path: "/editor/sequences/:id/requests",
		authorization: scoped("sequence", "request"),
		summary: "Submit discussion or a request",
		description:
			"Discussion returns 201 and never invokes inference. Ask is read-only. Owner edit returns a durable request ID immediately; retries reuse that request.",
		body: EditorRequestSchema,
		status: 202,
		alternateStatus: 201,
		response: z.object({ id, state: z.string().optional() }).strict(),
	}),
	operation({
		id: "editor.get_job",
		method: "GET",
		path: "/editor/jobs/:id",
		authorization: scoped("job", "read"),
		summary: "Read durable job status",
		description:
			"Resolve the job's project server-side and recheck access before returning progress or authorized result links.",
		status: 200,
		response: EditorJobSchema,
	}),
	operation({
		id: "editor.job_activity",
		method: "GET",
		path: "/editor/jobs/:id/activity",
		authorization: scoped("job", "read"),
		summary: "Read job activity",
		description: "Read the latest 200 stages, tool calls and results in chronological order.",
		status: 200,
		response: EditorActivitySchema,
	}),
	operation({
		id: "editor.cancel_job",
		method: "POST",
		path: "/editor/jobs/:id/cancel",
		authorization: scoped("job", "edit", true),
		summary: "Cancel a job",
		description:
			"Cancel pending work owned by the authorized project; the runner must check cancellation again before publishing.",
		body: empty,
		status: 200,
		response: ok,
	}),
	operation({
		id: "editor.retry_job",
		method: "POST",
		path: "/editor/jobs/:id/retry",
		authorization: scoped("job", "edit", true),
		summary: "Retry a failed job",
		description:
			"Retry eligible work without duplicating a successful request, reply or revision; recheck requester permissions.",
		body: z.object({ idempotencyKey: id }).strict(),
		status: 202,
		response: EditorJobSchema,
	}),
	operation({
		id: "editor.preflight_export",
		method: "POST",
		path: "/editor/sequences/:id/exports/preflight",
		authorization: scoped("sequence", "export"),
		summary: "Preflight a revision export",
		description:
			"Bind warnings, compatibility and byte estimates to the selected saved revision; check each original's download permission for portable exports.",
		body: exportSelection,
		status: 200,
		response: EditorPreflightSchema,
	}),
	operation({
		id: "editor.create_export",
		method: "POST",
		path: "/editor/sequences/:id/exports",
		authorization: scoped("sequence", "export"),
		summary: "Export a saved revision",
		description:
			"Validate the bound preflight, required warning acceptances and per-original download rights before queuing an immutable artifact.",
		body: EditorExportSchema,
		status: 202,
		response: EditorJobSchema,
	}),
];

export function editorOperationById(id: string): EditorOperation | undefined {
	return EDITOR_OPERATIONS.find((op) => op.id === id);
}

/** Call with authenticated identity and database-backed checks, again at tool execution/publication. */
export async function authorizeEditorOperation(
	op: EditorOperation,
	input: { params?: unknown; body?: unknown },
	checks: {
		assertOwner(): Promise<void>;
		resolveProject(resource: EditorResource, id: string): Promise<string>;
		assertProjectAccess(projectId: string, permission: EditorPermission): Promise<void>;
	},
): Promise<{ projectId?: string; body: unknown }> {
	const params = op.params?.parse(input.params) as { id: string } | undefined;
	const body = op.body?.parse(input.body);
	let permission = op.authorization.permission;
	if (permission === "request") {
		const request = EditorRequestSchema.parse(body);
		permission = request.action === "discussion" ? "read" : request.action;
	}
	if (op.authorization.owner || permission === "edit") await checks.assertOwner();
	if (!op.authorization.resource) return { body };
	if (!params) throw new Error("Scoped editor operation requires a resource ID");
	const projectId = await checks.resolveProject(op.authorization.resource, params.id);
	await checks.assertProjectAccess(projectId, permission);
	return { projectId, body };
}
