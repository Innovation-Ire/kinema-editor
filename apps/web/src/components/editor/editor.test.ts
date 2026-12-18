import { afterEach, describe, expect, it, vi } from "vitest";
import {
	canCreateEditorExport,
	type EditorMedia,
	type EditorPreflight,
	type EditorSession,
	editorApi,
	editorFileChecksum,
	editorKey,
	editorPath,
	editorSourceRanges,
	editorUploadChunk,
	editorUploadState,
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

describe("source snapshots", () => {
	const asset: EditorMedia = {
		id: "a",
		name: "Camera A",
		state: "ready",
		durationFrames: 100,
		frameRate: { numerator: 24, denominator: 1 },
		bytes: 1000,
	};
	it("preserves repeated sources and independent exclusive trims in chosen order", () => {
		expect(
			editorSourceRanges(
				[
					{ mediaId: "a", start: "10", end: "20" },
					{ mediaId: "a", start: "30", end: "80" },
				],
				[asset],
			),
		).toEqual([
			{ mediaId: "a", sourceInFrame: 10, sourceOutFrame: 20 },
			{ mediaId: "a", sourceInFrame: 30, sourceOutFrame: 80 },
		]);
	});
	it("blocks empty, missing, changed and out-of-bounds sources", () => {
		expect(() => editorSourceRanges([], [asset])).toThrow();
		for (const state of ["missing", "changed", "importing", "failed"] as const)
			expect(() =>
				editorSourceRanges([{ mediaId: "a", start: "0", end: "10" }], [{ ...asset, state }]),
			).toThrow();
		expect(() => editorSourceRanges([{ mediaId: "a", start: "0", end: "101" }], [asset])).toThrow();
	});
});
describe("resumable upload transport", () => {
	afterEach(() => vi.unstubAllGlobals());
	it("sends bounded binary chunks with the acknowledged offset and CSRF protection", async () => {
		const fetch = vi
			.fn()
			.mockResolvedValue(
				new Response(JSON.stringify({ id: "up", offset: 8, size: 8, state: "uploading", chunkBytes: 4 })),
			);
		vi.stubGlobal("fetch", fetch);
		const chunk = new Blob(["data"]);
		await editorUploadChunk({ csrfToken: "csrf" } as EditorSession, "up", "project", 4, chunk);
		expect(fetch).toHaveBeenCalledWith(
			"/api/editor/projects/project/uploads/up",
			expect.objectContaining({
				method: "PUT",
				credentials: "same-origin",
				body: chunk,
				headers: { "content-type": "application/octet-stream", "x-csrf-token": "csrf", "upload-offset": "4" },
			}),
		);
	});
});

describe("secure upload declarations", () => {
	it("computes the standard SHA-256 before declaring an upload", async () => {
		expect(await editorFileChecksum(new Blob(["abc"]))).toBe(
			"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
		);
	});
	it("maps completed media acknowledgements without retransmitting", () => {
		expect(
			editorUploadState({ id: "up", offset: 12, size: 12, expiresAt: 0, mediaId: "asset" }),
		).toMatchObject({ state: "complete", offset: 12 });
	});
	it("sends CSRF-protected DELETE to cancel the project-scoped upload", async () => {
		const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
		vi.stubGlobal("fetch", fetch);
		try {
			await editorApi("/projects/p/uploads/up", {
				session: { csrfToken: "csrf" } as EditorSession,
				method: "DELETE",
			});
			expect(fetch).toHaveBeenCalledWith(
				"/api/editor/projects/p/uploads/up",
				expect.objectContaining({
					method: "DELETE",
					headers: { "content-type": "application/json", "x-csrf-token": "csrf" },
				}),
			);
		} finally {
			vi.unstubAllGlobals();
		}
	});
});
