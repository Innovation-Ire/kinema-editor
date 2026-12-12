import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import type { KinemaEvent } from "#shared/api.ts";
import { fakeServer, makeEvent } from "../test/fake-server.ts";
import { ApiError, bearerAuth, KinemaApi } from "./api.ts";
import { SseParser, tailEvents } from "./sse.ts";

describe("SseParser", () => {
	test("messages split across chunks, CRLF and CR line endings, multi-line data", () => {
		const parser = new SseParser();
		expect(parser.push("id: 1\r\nevent: video.re")).toEqual([]);
		expect(parser.push('ady\r\ndata: {"a":\r')).toEqual([]);
		expect(parser.push("\ndata: 1}\r\n\r\n")).toEqual([{ id: "1", event: "video.ready", data: '{"a":\n1}' }]);
		expect(parser.push("data: two\r\rdata:three\n\n")).toEqual([
			{ id: "1", event: "message", data: "two" },
			{ id: "1", event: "message", data: "three" },
		]);
	});

	test("comments, retry, blank events and unknown fields", () => {
		const parser = new SseParser();
		const messages = parser.push(": keep-alive\n\nretry: 2500\n\nfoo: bar\nid: 7\n\nretry: soon\ndata\n\n");
		expect(parser.retryMs).toBe(2500);
		expect(parser.lastEventId).toBe("7");
		expect(messages).toEqual([{ id: "7", event: "message", data: "" }]);
	});
});

describe("tailEvents", () => {
	const KEY = "knm_abc123_s3cret";
	const fake = fakeServer({ apiKey: KEY });
	const api = new KinemaApi(fake.origin, bearerAuth(KEY));
	afterAll(() => fake.server.stop(true));
	beforeEach(() => {
		fake.reset();
		fake.db.events = [1, 2, 3, 4, 5].map((id) =>
			makeEvent(id, { type: id % 2 ? "video.ready" : "comment.created" }),
		);
	});

	const open = (lastEventId: string | null, signal: AbortSignal) =>
		api.send("GET", "/api/events/stream", {
			query: { after: lastEventId },
			headers: { accept: "text/event-stream", ...(lastEventId ? { "last-event-id": lastEventId } : {}) },
			retry: false,
			timeoutMs: null,
			signal,
		});

	test("reconnects with Last-Event-ID after the stream drops, missing and repeating nothing", async () => {
		fake.db.streamBatch = 2; // the server closes the stream after every two events
		const seen: KinemaEvent[] = [];
		const waits: number[] = [];
		const last = await tailEvents({
			open,
			sleep: async (ms) => {
				waits.push(ms);
			},
			onEvent: (e) => {
				seen.push(e);
				return seen.length < 5;
			},
		});
		expect(seen.map((e) => e.id)).toEqual([1, 2, 3, 4, 5]);
		expect(last).toBe("5");
		const streams = fake.requests.filter((r) => r.path === "/api/events/stream");
		expect(streams.map((r) => r.headers.get("last-event-id"))).toEqual([null, "2", "4"]);
		expect(streams.every((r) => r.headers.get("authorization") === `Bearer ${KEY}`)).toBe(true);
		// The server asked for `retry: 10`.
		expect(waits).toEqual([10, 10]);
	});

	test("starts after --after, and stops when told to", async () => {
		const seen: number[] = [];
		await tailEvents({
			open,
			lastEventId: "3",
			sleep: async () => {},
			onEvent: (e) => {
				seen.push(e.id);
				return e.id < 5;
			},
		});
		expect(seen).toEqual([4, 5]);
		expect(fake.requests[0]?.headers.get("last-event-id")).toBe("3");
	});

	test("an auth error ends the tail instead of reconnecting forever", async () => {
		const bad = new KinemaApi(fake.origin, bearerAuth("knm_abc123_wrong"));
		const attempt = tailEvents({
			open: (_id, signal) => bad.send("GET", "/api/events/stream", { retry: false, timeoutMs: null, signal }),
			sleep: async () => {},
			onEvent: () => true,
		});
		await expect(attempt).rejects.toBeInstanceOf(ApiError);
		expect(fake.requests).toHaveLength(1);
	});

	test("a stream that keeps closing empty gives up after maxFailures", async () => {
		fake.db.events = [];
		const attempt = tailEvents({ open, maxFailures: 3, sleep: async () => {}, onEvent: () => true });
		await expect(attempt).rejects.toThrow("keeps closing");
	});
});
