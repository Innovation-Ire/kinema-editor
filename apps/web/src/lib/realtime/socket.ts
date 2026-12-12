// A WebSocket to /api/rooms/* that reconnects on its own: exponential backoff
// with full jitter (capped at 30s), an immediate retry when the browser comes
// back online or the tab becomes visible, and a "ping" keepalive the room DOs
// answer with "pong" without waking up.

export type RealtimeStatus = "idle" | "connecting" | "open" | "reconnecting";

export type ReconnectingSocket = {
	/** Sends if open; drops the message otherwise (callers resend state on open). */
	send(data: string): void;
	close(): void;
};

type Options = {
	/** Path under the current origin, e.g. `/api/rooms/video/abc`. */
	path: string;
	onMessage(data: unknown): void;
	/** `reconnected` is false for the first open and true for every later one. */
	onOpen?(reconnected: boolean): void;
	onStatus?(status: RealtimeStatus): void;
};

const BASE_DELAY_MS = 500;
const MAX_DELAY_MS = 30_000;
const PING_INTERVAL_MS = 25_000;
/** No frame at all (pong included) for this long means the connection is dead. */
const DEAD_AFTER_MS = 60_000;

export function socketUrl(path: string): string {
	const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
	return `${protocol}//${window.location.host}${path}`;
}

export function connectReconnectingSocket({
	path,
	onMessage,
	onOpen,
	onStatus,
}: Options): ReconnectingSocket {
	let ws: WebSocket | null = null;
	let closed = false;
	let attempt = 0;
	let hasOpened = false;
	let retryTimer: ReturnType<typeof setTimeout> | undefined;
	let pingTimer: ReturnType<typeof setInterval> | undefined;
	let lastFrameAt = 0;

	const clearTimers = () => {
		clearTimeout(retryTimer);
		clearInterval(pingTimer);
		retryTimer = undefined;
		pingTimer = undefined;
	};

	const connect = () => {
		if (closed) return;
		clearTimers();
		onStatus?.(hasOpened || attempt > 0 ? "reconnecting" : "connecting");
		const socket = new WebSocket(socketUrl(path));
		ws = socket;

		socket.onopen = () => {
			if (ws !== socket) return;
			attempt = 0;
			lastFrameAt = Date.now();
			onStatus?.("open");
			onOpen?.(hasOpened);
			hasOpened = true;
			pingTimer = setInterval(() => {
				if (Date.now() - lastFrameAt > DEAD_AFTER_MS) {
					socket.close(4000, "keepalive timeout");
					scheduleRetry(socket);
					return;
				}
				socket.send("ping");
			}, PING_INTERVAL_MS);
		};

		socket.onmessage = (event) => {
			if (ws !== socket) return;
			lastFrameAt = Date.now();
			if (typeof event.data !== "string" || event.data === "pong") return;
			let data: unknown;
			try {
				data = JSON.parse(event.data);
			} catch {
				return;
			}
			onMessage(data);
		};

		socket.onclose = () => scheduleRetry(socket);
	};

	const scheduleRetry = (socket: WebSocket) => {
		if (closed || ws !== socket) return;
		ws = null;
		clearTimers();
		onStatus?.("reconnecting");
		const ceiling = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** attempt);
		attempt++;
		retryTimer = setTimeout(connect, Math.random() * ceiling);
	};

	/** Skip the backoff wait when the network or the tab comes back. */
	const retryNow = () => {
		if (closed || ws || document.visibilityState === "hidden") return;
		connect();
	};
	const onVisibility = () => {
		if (document.visibilityState === "visible") retryNow();
	};
	window.addEventListener("online", retryNow);
	document.addEventListener("visibilitychange", onVisibility);

	connect();

	return {
		send(data) {
			if (ws?.readyState === WebSocket.OPEN) ws.send(data);
		},
		close() {
			closed = true;
			clearTimers();
			window.removeEventListener("online", retryNow);
			document.removeEventListener("visibilitychange", onVisibility);
			const socket = ws;
			ws = null;
			if (socket) {
				socket.onopen = null;
				socket.onmessage = null;
				socket.onclose = null;
				// Closing a CONNECTING socket logs a browser warning; let it finish and close then.
				if (socket.readyState === WebSocket.CONNECTING) {
					socket.onopen = () => socket.close(1000);
				} else {
					socket.close(1000);
				}
			}
		},
	};
}
