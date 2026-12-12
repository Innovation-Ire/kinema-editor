// What the Mux emulator's parts share (emulator.ts, images.ts, stream.ts,
// transcripts.ts): Mux-style JSON and error responses, random ids, and the
// log they write through.
import { randomInt } from "node:crypto";

export type Log = (level: "info" | "warn" | "error", message: string, extra?: unknown) => void;

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
export function randomId(length: number): string {
	let out = "";
	for (let i = 0; i < length; i++) out += BASE62[randomInt(BASE62.length)];
	return out;
}

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json", ...headers },
	});
}

/** Mux's error body: `{ error: { type, messages } }`. */
export function muxError(status: number, type: string, message: string): Response {
	return json(status, { error: { type, messages: [message] } });
}
