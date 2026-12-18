import { afterEach, expect, test, vi } from "vitest";
import { api } from "./api.ts";
import { hostLoginDestination, hostMutationHeaders, safeHostDestination } from "./standalone.ts";
import { putPart } from "./upload/browser-upload.ts";

const assign = vi.fn();
function standalone() {
	vi.stubEnv("KINEMA_EDITOR_STANDALONE", "true");
	vi.stubGlobal("window", {
		location: {
			origin: "https://host.example",
			pathname: "/t/p/v/cut",
			search: "?version=2",
			hash: "#comment",
			assign,
		},
	});
}
afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.clearAllMocks();
});
test("cloud writes retain their original transport and never probe a host session", async () => {
	vi.stubEnv("KINEMA_EDITOR_STANDALONE", undefined);
	const fetcher = vi.fn().mockResolvedValue(Response.json({ ok: true }));
	vi.stubGlobal("fetch", fetcher);
	await api("/api/comments", { body: { text: "hello" } });
	expect(fetcher).toHaveBeenCalledTimes(1);
	expect(fetcher.mock.calls[0]?.[1].headers).toEqual({ "content-type": "application/json" });
});
test("standalone mutations obtain fresh session-bound CSRF and preserve write preconditions", async () => {
	standalone();
	const fetcher = vi
		.fn()
		.mockResolvedValueOnce(Response.json({ user: { id: "owner" }, csrfToken: "first" }))
		.mockResolvedValueOnce(Response.json({ ok: true }))
		.mockResolvedValueOnce(Response.json({ user: { id: "owner" }, csrfToken: "second" }))
		.mockResolvedValueOnce(Response.json({ ok: true }));
	vi.stubGlobal("fetch", fetcher);
	await api("/api/comments/c", {
		method: "PATCH",
		body: { text: "update" },
		ifMatch: "etag",
		idempotencyKey: "key",
	});
	await api("/api/comments/c", { method: "DELETE" });
	expect(fetcher.mock.calls[0]?.[0]).toBe("/api/editor/session");
	expect(fetcher.mock.calls[0]?.[1]).toMatchObject({
		cache: "no-store",
		credentials: "same-origin",
		redirect: "error",
	});
	expect(fetcher.mock.calls[1]?.[1].headers).toMatchObject({
		"x-csrf-token": "first",
		"if-match": '"etag"',
		"idempotency-key": "key",
	});
	expect(fetcher.mock.calls[3]?.[1].headers).toEqual({ "x-csrf-token": "second" });
});
test("anonymous mutations stop before writing and preserve the legacy deep link", async () => {
	standalone();
	const fetcher = vi.fn().mockResolvedValue(Response.json({ user: null, csrfToken: "" }));
	vi.stubGlobal("fetch", fetcher);
	await expect(api("/api/comments", { body: {} })).rejects.toThrow("Sign in");
	expect(fetcher).toHaveBeenCalledTimes(1);
	expect(assign).toHaveBeenCalledWith("/editor?next=%2Ft%2Fp%2Fv%2Fcut%3Fversion%3D2%23comment");
});
test("host tokens cannot leak to external URLs and reads need no CSRF", async () => {
	standalone();
	const fetcher = vi.fn();
	vi.stubGlobal("fetch", fetcher);
	await expect(hostMutationHeaders("https://other.example/api/upload", "PUT")).rejects.toThrow("same-origin");
	expect(await hostMutationHeaders("/api/video", "GET")).toEqual({});
	expect(fetcher).not.toHaveBeenCalled();
});
test("login destinations keep editor revision/comment state and reject open redirects", () => {
	expect(hostLoginDestination("/editor?sequence=s&revision=r&comment=c")).toBe(
		"/editor?sequence=s&revision=r&comment=c",
	);
	for (const path of ["https://evil", "//evil", "/\\evil", "/sign-in?next=x", "/setup"])
		expect(safeHostDestination(path)).toBe("/editor");
});
test("attachment byte PUT includes host CSRF while preserving upload progress and ETag", async () => {
	standalone();
	vi.stubGlobal(
		"fetch",
		vi.fn().mockResolvedValue(Response.json({ user: { id: "owner" }, csrfToken: "token" })),
	);
	const headers: Record<string, string> = {};
	const listeners: Record<string, () => void> = {};
	class Xhr {
		status = 200;
		upload = { addEventListener: vi.fn() };
		open = vi.fn();
		setRequestHeader(name: string, value: string) {
			headers[name] = value;
		}
		addEventListener(name: string, callback: () => void) {
			listeners[name] = callback;
		}
		getResponseHeader() {
			return '"etag"';
		}
		send() {
			listeners.load?.();
		}
		abort() {}
	}
	vi.stubGlobal("XMLHttpRequest", Xhr);
	expect(
		await putPart("/api/attachments/upload/token", new Blob(["data"]), new AbortController().signal, vi.fn()),
	).toBe('"etag"');
	expect(headers).toEqual({ "x-csrf-token": "token" });
});
