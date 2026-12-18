import { createHash } from "node:crypto";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	acceptEditorSession,
	canCreateEditorExport,
	clearEditorIdentity,
	driveFolderId,
	EDITOR_HASH_CHUNK_BYTES,
	type EditorMedia,
	type EditorPreflight,
	type EditorSession,
	editorApi,
	editorFileChecksum,
	editorKey,
	editorPath,
	editorSearch,
	editorSessionKey,
	editorSourceRanges,
	editorUploadChunk,
	editorUploadState,
	parseEditorRange,
} from "../../lib/queries/editor.ts";

describe("editor request boundaries", () => {
	it("retains editor deep links and only accepts bounded navigation fields", () => {
		const link = { project: "folder", sequence: "sequence", revision: "revision", comment: "comment" };
		expect(editorSearch({ ...link, next: "/other" })).toEqual(link);
		expect(editorSearch({ project: "", sequence: [], revision: "r".repeat(257), comment: 1 })).toEqual({});
	});
	it("extracts a Drive folder ID without forwarding sharing parameters or accepting other sites", () => {
		expect(driveFolderId(" id-_123 ")).toBe("id-_123");
		expect(driveFolderId("https://drive.google.com/drive/folders/abc?usp=sharing")).toBe("abc");
		expect(driveFolderId("https://drive.google.com/drive/u/1/folders/abc/")).toBe("abc");
		for (const input of [
			"",
			"a".repeat(257),
			"https://example.com/drive/folders/abc",
			"https://drive.google.com/file/d/abc/view",
		])
			expect(driveFolderId(input)).toBeUndefined();
	});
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

describe("bounded incremental hashing", () => {
	it("matches SHA-256 across chunk and padding boundaries without reading the entire file", async () => {
		const bytes = new Uint8Array(EDITOR_HASH_CHUNK_BYTES * 2 + 65).fill(123);
		const blob = new Blob([bytes]);
		const whole = vi.spyOn(blob, "arrayBuffer");
		const slices = vi.spyOn(blob, "slice");
		const progress = vi.fn();
		expect(await editorFileChecksum(blob, undefined, progress)).toBe(
			createHash("sha256").update(bytes).digest("hex"),
		);
		expect(whole).not.toHaveBeenCalled();
		expect(slices).toHaveBeenCalledTimes(3);
		for (const [start, end] of slices.mock.calls)
			expect((end ?? 0) - (start ?? 0)).toBeLessThanOrEqual(EDITOR_HASH_CHUNK_BYTES);
		expect(progress).toHaveBeenLastCalledWith(1);
	});
	it("cancels between chunks before reading or uploading the remainder", async () => {
		const controller = new AbortController();
		const blob = new Blob([new Uint8Array(EDITOR_HASH_CHUNK_BYTES * 3)]);
		const slices = vi.spyOn(blob, "slice");
		await expect(editorFileChecksum(blob, controller.signal, () => controller.abort())).rejects.toMatchObject(
			{ name: "AbortError" },
		);
		expect(slices).toHaveBeenCalledTimes(1);
	});
	it("does not impose a file-size cap before incremental processing", async () => {
		const controller = new AbortController();
		const slice = vi.fn(() => new Blob([new Uint8Array(EDITOR_HASH_CHUNK_BYTES)]));
		const source = { size: 1024 * 1024 * 1024, slice } as unknown as Blob;
		await expect(
			editorFileChecksum(source, controller.signal, () => controller.abort()),
		).rejects.toMatchObject({ name: "AbortError" });
		expect(slice).toHaveBeenCalledWith(0, EDITOR_HASH_CHUNK_BYTES);
	});
	it("supports the empty SHA-256 digest and immediate cancellation", async () => {
		expect(await editorFileChecksum(new Blob([]))).toBe(createHash("sha256").digest("hex"));
		const controller = new AbortController();
		controller.abort();
		const source = new Blob(["x"]);
		const slice = vi.spyOn(source, "slice");
		await expect(editorFileChecksum(source, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
		expect(slice).not.toHaveBeenCalled();
	});
});
describe("editor identity cache boundaries", () => {
	const session = {
		hostId: "host",
		user: { id: "alice", name: "Alice", role: "owner" },
		csrfToken: "csrf",
		devices: [],
		setupRequired: false,
	} as EditorSession;
	it("evicts previous identity data before accepting a changed user or host", async () => {
		for (const next of [
			{ ...session, user: { name: "Bob", role: "owner" as const, id: "bob" } },
			{ ...session, hostId: "another" },
			{ ...session, user: null },
		]) {
			const client = new QueryClient();
			client.setQueryData(editorSessionKey(), session);
			client.setQueryData([...editorKey(session), "projects"], { private: true });
			expect(await acceptEditorSession(client, next)).toBe(next);
			expect(client.getQueryCache().findAll({ queryKey: ["editor"] })).toHaveLength(0);
			client.clear();
		}
	});
	it("cancels pending old-identity reads and clears the authenticated session on logout", async () => {
		const client = new QueryClient();
		client.setQueryData(editorSessionKey(), session);
		let aborted = false;
		const pending = client
			.fetchQuery({
				queryKey: [...editorKey(session), "projects"],
				queryFn: ({ signal }) =>
					new Promise((resolve) => {
						signal.addEventListener("abort", () => {
							aborted = true;
							resolve({ private: true });
						});
					}),
			})
			.catch(() => undefined);
		await clearEditorIdentity(client, session);
		await pending;
		expect(aborted).toBe(true);
		expect(client.getQueryData(editorSessionKey())).toMatchObject({ user: null, csrfToken: "", devices: [] });
		expect(client.getQueryCache().findAll({ queryKey: ["editor"] })).toHaveLength(0);
		client.clear();
	});
	it("preserves cache for unchanged identity and separates browser origins", async () => {
		const client = new QueryClient();
		client.setQueryData(editorSessionKey(), session);
		const key = [...editorKey(session), "projects"];
		client.setQueryData(key, { private: true });
		await acceptEditorSession(client, session);
		expect(client.getQueryData(key)).toEqual({ private: true });
		vi.stubGlobal("location", { origin: "https://a.example" });
		const a = editorKey(session);
		vi.stubGlobal("location", { origin: "https://b.example" });
		expect(editorKey(session)).not.toEqual(a);
		vi.unstubAllGlobals();
		client.clear();
	});
});
