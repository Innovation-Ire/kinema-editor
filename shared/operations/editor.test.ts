import { expect, test } from "vitest";
import { OPERATIONS, operationById } from "../operations.ts";
import {
	authorizeEditorOperation,
	EDITOR_OPERATIONS,
	EditorExportSchema,
	EditorRangeSchema,
	EditorRequestSchema,
	editorOperationById,
} from "./editor.ts";

const request = {
	action: "ask",
	text: "Explain this cut",
	expectedRevisionId: "revision",
	idempotencyKey: "request-key",
};
function op(id: string) {
	const result = editorOperationById(`editor.${id}`);
	if (!result) throw new Error(`Missing operation: ${id}`);
	return result;
}
function checks() {
	const calls: string[] = [];
	return {
		calls,
		async assertOwner() {
			calls.push("owner");
		},
		async resolveProject(resource: string, id: string) {
			calls.push(`resolve:${resource}:${id}`);
			return "project-from-database";
		},
		async assertProjectAccess(project: string, permission: string) {
			calls.push(`${permission}:${project}`);
		},
	};
}

test("host contracts remain separate from cloud routes and public MCP tools", () => {
	const ids = new Set<string>();
	const paths = new Set<string>();
	for (const entry of EDITOR_OPERATIONS) {
		expect(entry.mcp).toBe(false);
		expect(operationById(entry.id)).toBe(undefined);
		expect(!ids.has(entry.id)).toBeTruthy();
		ids.add(entry.id);
		const path = `${entry.method} ${entry.path}`;
		expect(!paths.has(path)).toBeTruthy();
		paths.add(path);
		expect(Object.keys(entry.params?.shape ?? {})).toEqual(entry.path.includes(":id") ? ["id"] : []);
		expect(entry.description.length > 40).toBeTruthy();
	}
	expect(OPERATIONS.every((entry) => !entry.path.startsWith("/editor"))).toBeTruthy();
	expect(editorOperationById("editor.apply_edit_batch")).toBe(undefined);
	expect(editorOperationById("editor.publish")).toBe(undefined);
});

test("request contract preserves annotations, follow-ups and original thread identity", () => {
	const input = {
		...request,
		origin: {
			commentId: "comment",
			parentId: "parent",
			videoId: "original-video",
			revisionId: "old-revision",
		},
		followUpRequestId: "first-request",
		annotation: { v: 1, shapes: [{ type: "highlight", color: "red", x: 0, y: 0, w: 0.2, h: 0.2 }] },
		annotationFrame: 0,
		range: { startFrame: 0, endFrame: 24, occurrenceId: "second-A" },
	};
	expect(EditorRequestSchema.parse(input)).toEqual(input);
	expect(EditorRequestSchema.safeParse({ ...request, expectedRevisionId: null }).success).toBeTruthy();
	for (const extra of [
		{ projectId: "another-project" },
		{ requesterId: "owner" },
		{ operations: [] },
		{ shell: "command" },
	]) {
		expect(EditorRequestSchema.safeParse({ ...request, ...extra }).success).toBe(false);
	}
	for (const range of [
		{ startFrame: 2, endFrame: 2 },
		{ startFrame: -1, endFrame: 2 },
		{ startFrame: 0.5, endFrame: 2 },
		{ startFrame: 0, endFrame: Number.MAX_SAFE_INTEGER + 1 },
	]) {
		expect(EditorRangeSchema.safeParse(range).success).toBe(false);
	}
});

test("discussion and Ask use project read/ask permission without owner mutation authority", async () => {
	for (const action of ["discussion", "ask"]) {
		const auth = checks();
		await authorizeEditorOperation(
			op("request"),
			{ params: { id: "sequence" }, body: { ...request, action } },
			auth,
		);
		expect(auth.calls).toEqual([
			"resolve:sequence:sequence",
			`${action === "discussion" ? "read" : "ask"}:project-from-database`,
		]);
	}
});

test("edits require owner and database-resolved project authorization on every call", async () => {
	const auth = checks();
	for (let i = 0; i < 2; i++) {
		await authorizeEditorOperation(
			op("request"),
			{ params: { id: "sequence" }, body: { ...request, action: "edit" } },
			auth,
		);
	}
	expect(auth.calls).toEqual(
		Array(2).fill(["owner", "resolve:sequence:sequence", "edit:project-from-database"]).flat(),
	);
	const revoked = {
		...checks(),
		async assertOwner() {
			throw new Error("revoked owner");
		},
	};
	await expect(
		authorizeEditorOperation(
			op("request"),
			{ params: { id: "sequence" }, body: { ...request, action: "edit" } },
			revoked,
		),
	).rejects.toThrow(/revoked owner/);
	expect(revoked.calls).toEqual([]);
});

test("cross-project job reads and mutations fail closed", async () => {
	for (const [id, body] of [
		["get_job", undefined],
		["job_activity", undefined],
		["cancel_job", {}],
		["retry_job", { idempotencyKey: "retry" }],
	] as const) {
		const auth = {
			...checks(),
			async assertProjectAccess() {
				throw new Error("project access denied");
			},
		};
		await expect(
			authorizeEditorOperation(op(id), { params: { id: "foreign-job" }, body }, auth),
		).rejects.toThrow(/project access denied/);
		expect(auth.calls.includes("resolve:job:foreign-job")).toBeTruthy();
	}
});

test("portable export requires explicit consent and project export rights", async () => {
	const body = {
		revisionId: "saved-version-2",
		format: "portable",
		preflightId: "preflight",
		fullOriginalConsent: false,
		acceptedWarnings: [],
		idempotencyKey: "export",
	};
	expect(EditorExportSchema.safeParse(body).success).toBe(false);
	const auth = checks();
	const allowed = { ...body, fullOriginalConsent: true };
	expect(
		(await authorizeEditorOperation(op("create_export"), { params: { id: "sequence" }, body: allowed }, auth))
			.body,
	).toEqual(allowed);
	expect(auth.calls).toEqual(["resolve:sequence:sequence", "export:project-from-database"]);
	expect(EditorExportSchema.safeParse({ ...allowed, format: "otioz" }).success).toBe(false);
});

test("malformed input cannot invoke authorization or smuggle project IDs", async () => {
	const auth = checks();
	await expect(
		authorizeEditorOperation(
			op("request"),
			{ params: { id: "sequence", projectId: "foreign" }, body: request },
			auth,
		),
	).rejects.toThrow();
	await expect(
		authorizeEditorOperation(
			op("request"),
			{ params: { id: "sequence" }, body: { ...request, action: "publish" } },
			auth,
		),
	).rejects.toThrow();
	expect(auth.calls).toEqual([]);
});
