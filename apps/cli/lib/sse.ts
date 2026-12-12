// Server-sent events for `kinema events tail`: a parser for the wire format
// (html.spec.whatwg.org, "Parsing an event stream") and a loop that keeps the
// stream open, reconnecting with Last-Event-ID so no event is missed or
// repeated.

import type { KinemaEvent } from "#shared/api.ts";
import { ApiError, AuthError, backoffMs } from "./api.ts";
import { warn } from "./format.ts";

export type SseMessage = { id: string | null; event: string; data: string };

/** Incremental parser: feed it text as it arrives, get complete messages back. */
export class SseParser {
	private buffer = "";
	private data: string[] = [];
	private event = "";
	/** The last event id the stream set; it persists across messages, as in EventSource. */
	lastEventId: string | null = null;
	/** The reconnect delay the stream last asked for with `retry:`. */
	retryMs: number | null = null;

	push(chunk: string): SseMessage[] {
		this.buffer += chunk;
		const messages: SseMessage[] = [];
		for (;;) {
			const match = /\r\n|\n|\r/.exec(this.buffer);
			// A lone \r at the end may be the first half of \r\n; wait for more.
			if (!match || (match[0] === "\r" && match.index === this.buffer.length - 1)) break;
			const line = this.buffer.slice(0, match.index);
			this.buffer = this.buffer.slice(match.index + match[0].length);
			const message = this.line(line);
			if (message) messages.push(message);
		}
		return messages;
	}

	private line(line: string): SseMessage | null {
		if (line === "") {
			const message =
				this.data.length > 0
					? { id: this.lastEventId, event: this.event || "message", data: this.data.join("\n") }
					: null;
			this.data = [];
			this.event = "";
			return message;
		}
		if (line.startsWith(":")) return null; // comment / heartbeat
		const colon = line.indexOf(":");
		const field = colon === -1 ? line : line.slice(0, colon);
		let value = colon === -1 ? "" : line.slice(colon + 1);
		if (value.startsWith(" ")) value = value.slice(1);
		if (field === "data") this.data.push(value);
		else if (field === "event") this.event = value;
		else if (field === "id" && !value.includes("\0")) this.lastEventId = value;
		else if (field === "retry" && /^\d+$/.test(value)) this.retryMs = Number(value);
		return null;
	}
}

export type TailOptions = {
	/** Opens the stream; `lastEventId` is null on the first connection unless resuming. */
	open: (lastEventId: string | null, signal: AbortSignal) => Promise<Response>;
	/** Called for each event; return false to stop. */
	onEvent: (event: KinemaEvent) => boolean | undefined | Promise<boolean | undefined>;
	lastEventId?: string | null;
	signal?: AbortSignal;
	/** Reconnect delay before the server sets one with `retry:`. */
	initialRetryMs?: number;
	/** Give up after this many reconnects in a row without receiving anything. */
	maxFailures?: number;
	sleep?: (ms: number) => Promise<void>;
};

/** Errors that reconnecting won't fix. */
function isFatal(error: unknown): boolean {
	if (error instanceof AuthError) return true;
	if (error instanceof ApiError) return error.status >= 400 && error.status < 500 && error.status !== 408;
	return false;
}

function asEvent(message: SseMessage): KinemaEvent | null {
	if (message.event !== "message" && !message.event.includes(".")) return null; // ping, hello, ...
	try {
		const value = JSON.parse(message.data) as KinemaEvent;
		return value && typeof value === "object" && typeof value.type === "string" ? value : null;
	} catch {
		return null;
	}
}

/**
 * Follows the event stream until `onEvent` returns false or the signal aborts.
 * Returns the last event id seen.
 */
export async function tailEvents(opts: TailOptions): Promise<string | null> {
	const sleep = opts.sleep ?? Bun.sleep;
	const maxFailures = opts.maxFailures ?? 20;
	let lastEventId = opts.lastEventId ?? null;
	let retryMs = opts.initialRetryMs ?? 1000;
	let failures = 0;
	const controller = new AbortController();
	const stop = () => controller.abort();
	opts.signal?.addEventListener("abort", stop, { once: true });
	try {
		for (;;) {
			if (controller.signal.aborted) return lastEventId;
			let received = false;
			try {
				const res = await opts.open(lastEventId, controller.signal);
				if (!res.body) throw new Error("the event stream has no body");
				const parser = new SseParser();
				const decoder = new TextDecoder();
				for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
					const messages = parser.push(decoder.decode(chunk, { stream: true }));
					if (parser.retryMs !== null) retryMs = parser.retryMs;
					for (const message of messages) {
						received = true;
						const event = asEvent(message);
						if (message.id !== null) lastEventId = message.id;
						else if (event) lastEventId = String(event.id);
						if (event && (await opts.onEvent(event)) === false) {
							controller.abort();
							return lastEventId;
						}
					}
				}
			} catch (error) {
				if (controller.signal.aborted) return lastEventId;
				if (isFatal(error)) throw error;
				failures = received ? 0 : failures + 1;
				if (failures >= maxFailures) throw error;
				const delay = failures > 1 ? Math.max(retryMs, backoffMs(failures)) : retryMs;
				warn(
					`event stream dropped (${error instanceof Error ? error.message : error}); reconnecting in ${Math.ceil(delay / 1000)} s`,
				);
				await sleep(delay);
				continue;
			}
			// The server closed the stream cleanly: reconnect where we left off.
			failures = received ? 0 : failures + 1;
			if (failures >= maxFailures) throw new Error("the event stream keeps closing without sending anything");
			await sleep(failures > 1 ? Math.max(retryMs, backoffMs(failures)) : retryMs);
		}
	} finally {
		opts.signal?.removeEventListener("abort", stop);
	}
}
