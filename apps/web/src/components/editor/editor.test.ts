import { afterEach, describe, expect, it, vi } from "vitest";
import {
	canCreateEditorExport,
	type EditorPreflight,
	type EditorSession,
	editorApi,
	editorKey,
	editorPath,
	parseEditorRange,
} from "../../lib/queries/editor.ts";

describe("editor request boundaries", () => {
	it("keeps integer frame ranges exclusive and rejects malformed ranges", () => {
		expect(parseEditorRange("", "", 100)).toBeUndefined();
		expect(parseEditorRange("0", "100", 100)).toEqual({ startFrame: 0, endFrame: 100 });
		for (const [start, end] of [
			["", "2"],
			["2", "2"],
			["-1", "2"],
			["1.5", "2"],
			["0", "101"],
			["a", "2"],
		] as const)
			expect(() => parseEditorRange(start, end, 100)).toThrow();
	});
	it("isolates cache entries by host and owner", () => {
		const session = { hostId: "a", user: { id: "one" } } as EditorSession;
		expect(editorKey(session)).not.toEqual(editorKey({ ...session, hostId: "b" }));
		expect(editorKey(session)).not.toEqual(editorKey({ ...session, user: null }));
		expect(editorPath("sequences", "a/b")).toBe("/sequences/a%2Fb");
	});
});
describe("export preflight", () => {
	const preflight: EditorPreflight = {
		id: "check",
		revisionId: "v2",
		format: "portable",
		totalBytes: 100,
		blockers: [],
		warnings: [{ id: "gain", message: "Gain omitted", requiresAcceptance: true }],
		compatibility: [],
	};
	it("requires independent original consent and omission acceptance", () => {
		expect(canCreateEditorExport(preflight, false, ["gain"])).toBe(false);
		expect(canCreateEditorExport(preflight, true, [])).toBe(false);
		expect(canCreateEditorExport(preflight, true, ["gain"])).toBe(true);
	});
	it("never overrides missing media or inaccurate timing blockers", () => {
		expect(canCreateEditorExport({ ...preflight, blockers: ["Original missing"] }, true, ["gain"])).toBe(
			false,
		);
	});
	it("does not require original consent for timeline-only exports", () => {
		expect(canCreateEditorExport({ ...preflight, format: "otio", warnings: [] }, false, [])).toBe(true);
	});
});

describe("editor transport", () => {
	afterEach(() => vi.unstubAllGlobals());
	it("uses a same-origin session and CSRF token, never a bearer credential", async () => {
		const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: "request" }), { status: 202 }));
		vi.stubGlobal("fetch", fetch);
		const session = { csrfToken: "test-csrf" } as EditorSession;
		await editorApi("/sequences/cut/requests", {
			session,
			body: { action: "discussion", expectedRevisionId: "v1", idempotencyKey: "once" },
		});
		expect(fetch).toHaveBeenCalledWith(
			"/api/editor/sequences/cut/requests",
			expect.objectContaining({
				credentials: "same-origin",
				method: "POST",
				headers: { "content-type": "application/json", "x-csrf-token": "test-csrf" },
			}),
		);
		expect(JSON.parse(fetch.mock.calls[0]?.[1].body)).toEqual({
			action: "discussion",
			expectedRevisionId: "v1",
			idempotencyKey: "once",
		});
	});
	it("surfaces revision conflicts without pretending the request was queued", async () => {
		vi.stubGlobal(
			"fetch",
			vi
				.fn()
				.mockResolvedValue(
					new Response(
						JSON.stringify({ error: { code: "stale_revision", message: "Choose the affected occurrence" } }),
						{ status: 409 },
					),
				),
		);
		await expect(editorApi("/sequences/cut/requests", { body: {} })).rejects.toMatchObject({
			status: 409,
			code: "stale_revision",
			message: "Choose the affected occurrence",
		});
	});
	it("accepts empty successful revocation responses", async () => {
		vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 204 })));
		await expect(editorApi("/devices/device/revoke", { body: {} })).resolves.toBeUndefined();
	});
});
