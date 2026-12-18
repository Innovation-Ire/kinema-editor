import { focusManager, QueryClient } from "@tanstack/react-query";
import { afterEach, expect, test, vi } from "vitest";
import { connectHostEvents } from "./host-events.ts";

class Events {
	static current: Events;
	onopen: (() => void) | null = null;
	onmessage: ((event: { data: string }) => void) | null = null;
	onerror: (() => void) | null = null;
	close = vi.fn();
	constructor(readonly url: string) {
		Events.current = this;
	}
}
afterEach(() => {
	focusManager.setFocused(undefined);
	vi.unstubAllGlobals();
});
test("hidden tabs release the host connection and refresh when visible again", () => {
	vi.stubGlobal("EventSource", Events);
	const client = new QueryClient();
	const invalidate = vi.spyOn(client, "invalidateQueries");
	const connection = connectHostEvents(client, vi.fn());
	const first = Events.current;
	focusManager.setFocused(false);
	expect(first.close).toHaveBeenCalledOnce();
	first.onopen?.();
	expect(invalidate).not.toHaveBeenCalled();
	focusManager.setFocused(true);
	const next = Events.current;
	expect(next).not.toBe(first);
	next.onopen?.();
	expect(invalidate).toHaveBeenCalledWith({ type: "active" });
	connection.close();
	focusManager.setFocused(false);
	focusManager.setFocused(true);
	expect(Events.current).toBe(next);
});
test("durable SSE invalidates review data but never publishes presence or playheads", () => {
	vi.stubGlobal("EventSource", Events);
	const client = new QueryClient();
	const invalidate = vi.spyOn(client, "invalidateQueries");
	const status = vi.fn();
	const connection = connectHostEvents(client, status, "v/1");
	const stream = Events.current;
	expect(stream.url).toBe("/api/events/stream?video=v%2F1");
	stream.onopen?.();
	expect(status).toHaveBeenLastCalledWith("open");
	expect(invalidate).toHaveBeenCalledWith({ type: "active" });
	invalidate.mockClear();
	const event = {
		id: 1,
		type: "comment.attachment.added",
		createdAt: 1,
		teamId: "team",
		folderId: "folder",
		videoId: "v/1",
		commentId: "c",
		actor: null,
		data: {},
	};
	stream.onmessage?.({ data: JSON.stringify(event) });
	for (const key of [
		["comments", "video=v/1"],
		["attachments", "v/1"],
		["reactions", "v/1"],
	])
		expect(invalidate).toHaveBeenCalledWith({ queryKey: key });
	invalidate.mockClear();
	stream.onmessage?.({ data: JSON.stringify({ type: "presence", viewers: [{ playheadSeconds: 20 }] }) });
	stream.onmessage?.({ data: JSON.stringify({ ...event, videoId: "other" }) });
	expect(invalidate).not.toHaveBeenCalled();
	expect("send" in connection).toBe(false);
	connection.close();
	expect(stream.close).toHaveBeenCalled();
	stream.onmessage?.({ data: JSON.stringify(event) });
	expect(invalidate).not.toHaveBeenCalled();
});
test("revoked device stream clears cached data and returns to host login", async () => {
	vi.stubGlobal("EventSource", Events);
	const assign = vi.fn();
	vi.stubGlobal("window", { location: { pathname: "/t/team", search: "", hash: "", assign } });
	vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ user: null, csrfToken: "" })));
	const client = new QueryClient();
	const clear = vi.spyOn(client, "clear");
	const status = vi.fn();
	const connection = connectHostEvents(client, status);
	Events.current.onerror?.();
	await vi.waitFor(() => expect(clear).toHaveBeenCalled());
	expect(Events.current.close).toHaveBeenCalled();
	expect(status).toHaveBeenLastCalledWith("idle");
	expect(assign).toHaveBeenCalledWith("/editor?next=%2Ft%2Fteam");
	connection.close();
});
