// Durable Objects shim: the Worker's real DO classes (apps/worker/rooms/*) run in
// process, one instance per name, behind a namespace stub with the same
// surface the Worker uses (getByName/idFromName/get, fetch, RPC methods). The
// DurableObjectState stub implements the WebSocket Hibernation API
// (acceptWebSocket, getWebSockets, auto-response, attachments) and alarms, so
// presence and change signals behave as on Cloudflare. Sockets are bridged to
// real `ws` connections by the host's HTTP server (src/host/server.ts).
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type { WebSocketRequestResponsePair } from "./workerd-polyfills.ts";

type Listener = (event: { data?: unknown; code?: number; reason?: string; wasClean?: boolean }) => void;

/** The real socket a pair's client end is attached to (a `ws` WebSocket). */
export type RealSocket = {
	send(data: string | ArrayBuffer | Uint8Array): void;
	close(code?: number, reason?: string): void;
	readyState: number;
};

const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;

/** The server end a Durable Object holds. */
export class LocalWebSocket {
	readyState = OPEN;
	/** Set by the pair: the client end, which forwards to the real socket. */
	peer: LocalClientSocket | null = null;
	/** Set when a DO accepts it through the hibernation API. */
	owner: LocalDurableObjectState | null = null;
	private attachment: unknown = null;
	private readonly listeners = new Map<string, Set<Listener>>();
	private accepted = false;

	accept(): void {
		this.accepted = true;
	}

	send(data: string | ArrayBuffer | ArrayBufferView): void {
		if (this.readyState !== OPEN) throw new Error("WebSocket is not open");
		const payload =
			typeof data === "string" || data instanceof ArrayBuffer
				? data
				: (new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice().buffer as ArrayBuffer);
		this.peer?.deliverToReal(payload);
	}

	close(code = 1000, reason = ""): void {
		if (this.readyState >= CLOSING) return;
		this.readyState = CLOSING;
		this.peer?.closeReal(code, reason);
	}

	serializeAttachment(value: unknown): void {
		this.attachment = structuredClone(value);
	}

	deserializeAttachment(): unknown {
		return this.attachment === null ? null : structuredClone(this.attachment);
	}

	addEventListener(type: string, listener: Listener): void {
		let set = this.listeners.get(type);
		if (!set) {
			set = new Set();
			this.listeners.set(type, set);
		}
		set.add(listener);
	}

	removeEventListener(type: string, listener: Listener): void {
		this.listeners.get(type)?.delete(listener);
	}

	/** A message from the real client. */
	async receive(data: string | ArrayBuffer): Promise<void> {
		if (this.owner) {
			await this.owner.dispatchMessage(this, data);
			return;
		}
		if (this.accepted) for (const l of this.listeners.get("message") ?? []) l({ data });
	}

	/** The real client went away. */
	async closed(code: number, reason: string, wasClean: boolean): Promise<void> {
		const wasOpen = this.readyState < CLOSED;
		this.readyState = CLOSED;
		if (!wasOpen) return;
		if (this.owner) {
			await this.owner.dispatchClose(this, code, reason, wasClean);
			return;
		}
		for (const l of this.listeners.get("close") ?? []) l({ code, reason, wasClean });
	}
}

/** The client end, returned in the 101 response; the host attaches a real socket to it. */
export class LocalClientSocket {
	private real: RealSocket | null = null;
	private readonly backlog: (string | ArrayBuffer)[] = [];

	constructor(readonly server: LocalWebSocket) {
		server.peer = this;
	}

	attach(real: RealSocket): void {
		this.real = real;
		for (const message of this.backlog.splice(0)) real.send(message);
	}

	deliverToReal(data: string | ArrayBuffer): void {
		if (this.real) this.real.send(data);
		else this.backlog.push(data);
	}

	closeReal(code: number, reason: string): void {
		// 1005/1006 can't be sent on the wire.
		this.real?.close(code === 1005 || code === 1006 ? 1000 : code, reason);
	}
}

export class WebSocketPair {
	0: LocalClientSocket;
	1: LocalWebSocket;
	constructor() {
		const server = new LocalWebSocket();
		this[0] = new LocalClientSocket(server);
		this[1] = server;
	}
}

/**
 * Collects the client socket a DO hands back during one upgrade request, so
 * the HTTP server can attach the real socket however the response was copied
 * on its way out of Hono.
 */
export const upgradeScope = new AsyncLocalStorage<{ socket: LocalClientSocket | null }>();

type DurableObjectInstance = {
	fetch?(request: Request): Promise<Response> | Response;
	alarm?(): Promise<void> | void;
	webSocketMessage?(ws: LocalWebSocket, message: string | ArrayBuffer): Promise<void> | void;
	webSocketClose?(ws: LocalWebSocket, code: number, reason: string, wasClean: boolean): Promise<void> | void;
	webSocketError?(ws: LocalWebSocket, error: unknown): Promise<void> | void;
	[method: string]: unknown;
};

export type DurableObjectClass = new (state: never, env: never) => DurableObjectInstance;

export class LocalDurableObjectId {
	constructor(
		readonly name: string | undefined,
		private readonly hex: string,
	) {}
	toString(): string {
		return this.hex;
	}
	equals(other: LocalDurableObjectId): boolean {
		return other.toString() === this.hex;
	}
}

/** In-memory storage: get/put/delete/list and alarms. Nothing in Kinema's rooms persists data. */
class LocalStorage {
	private readonly data = new Map<string, unknown>();
	private alarmAt: number | null = null;
	private alarmTimer: ReturnType<typeof setTimeout> | null = null;

	constructor(private readonly runAlarm: () => Promise<void>) {}

	async get(key: string | string[]): Promise<unknown> {
		if (Array.isArray(key))
			return new Map(key.filter((k) => this.data.has(k)).map((k) => [k, this.data.get(k)]));
		return this.data.get(key);
	}
	async put(key: string | Record<string, unknown>, value?: unknown): Promise<void> {
		if (typeof key === "string") this.data.set(key, structuredClone(value));
		else for (const [k, v] of Object.entries(key)) this.data.set(k, structuredClone(v));
	}
	async delete(key: string | string[]): Promise<boolean | number> {
		if (Array.isArray(key)) return key.filter((k) => this.data.delete(k)).length;
		return this.data.delete(key);
	}
	async deleteAll(): Promise<void> {
		this.data.clear();
	}
	async list(options: { prefix?: string } = {}): Promise<Map<string, unknown>> {
		const keys = [...this.data.keys()].filter((k) => k.startsWith(options.prefix ?? "")).sort();
		return new Map(keys.map((k) => [k, this.data.get(k)]));
	}
	async getAlarm(): Promise<number | null> {
		return this.alarmAt;
	}
	async setAlarm(time: number | Date): Promise<void> {
		const at = typeof time === "number" ? time : time.getTime();
		this.alarmAt = at;
		if (this.alarmTimer) clearTimeout(this.alarmTimer);
		this.alarmTimer = setTimeout(
			() => {
				this.alarmAt = null;
				this.alarmTimer = null;
				void this.runAlarm();
			},
			Math.max(0, at - Date.now()),
		);
	}
	async deleteAlarm(): Promise<void> {
		this.alarmAt = null;
		if (this.alarmTimer) clearTimeout(this.alarmTimer);
		this.alarmTimer = null;
	}
	async transaction<T>(fn: (txn: LocalStorage) => Promise<T>): Promise<T> {
		return await fn(this);
	}
	get sql(): never {
		throw new Error("SQLite-backed Durable Object storage is not available in the local host");
	}
	close(): void {
		if (this.alarmTimer) clearTimeout(this.alarmTimer);
	}
}

export class LocalDurableObjectState {
	readonly storage: LocalStorage;
	instance: DurableObjectInstance | null = null;
	private readonly sockets = new Map<LocalWebSocket, string[]>();
	private autoResponse: WebSocketRequestResponsePair | null = null;
	private readonly autoResponseAt = new WeakMap<LocalWebSocket, Date>();

	constructor(
		readonly id: LocalDurableObjectId,
		private readonly onError: (error: unknown) => void,
	) {
		this.storage = new LocalStorage(async () => {
			try {
				await this.instance?.alarm?.();
			} catch (error) {
				this.onError(error);
			}
		});
	}

	waitUntil(promise: Promise<unknown>): void {
		promise.catch(this.onError);
	}

	async blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
		return await fn();
	}

	acceptWebSocket(ws: LocalWebSocket, tags: string[] = []): void {
		ws.owner = this;
		this.sockets.set(ws, tags);
	}

	getWebSockets(tag?: string): LocalWebSocket[] {
		return [...this.sockets.entries()]
			.filter(([ws, tags]) => ws.readyState < CLOSED && (tag === undefined || tags.includes(tag)))
			.map(([ws]) => ws);
	}

	getTags(ws: LocalWebSocket): string[] {
		return this.sockets.get(ws) ?? [];
	}

	setWebSocketAutoResponse(pair?: WebSocketRequestResponsePair): void {
		this.autoResponse = pair ?? null;
	}

	getWebSocketAutoResponse(): WebSocketRequestResponsePair | null {
		return this.autoResponse;
	}

	getWebSocketAutoResponseTimestamp(ws: LocalWebSocket): Date | null {
		return this.autoResponseAt.get(ws) ?? null;
	}

	async dispatchMessage(ws: LocalWebSocket, data: string | ArrayBuffer): Promise<void> {
		if (this.autoResponse && data === this.autoResponse.request) {
			// Answered without waking the object, as on Cloudflare.
			this.autoResponseAt.set(ws, new Date());
			ws.send(this.autoResponse.response);
			return;
		}
		try {
			await this.instance?.webSocketMessage?.(ws, data);
		} catch (error) {
			this.onError(error);
		}
	}

	async dispatchClose(ws: LocalWebSocket, code: number, reason: string, wasClean: boolean): Promise<void> {
		try {
			await this.instance?.webSocketClose?.(ws, code, reason, wasClean);
		} catch (error) {
			this.onError(error);
		} finally {
			this.sockets.delete(ws);
		}
	}

	close(): void {
		this.storage.close();
		for (const ws of this.sockets.keys()) ws.close(1001, "shutting down");
	}
}

function hexId(namespace: string, name: string): string {
	return createHash("sha256").update(`${namespace}:${name}`).digest("hex");
}

/**
 * A DurableObjectNamespace. `stub.fetch(request)` calls the instance's fetch;
 * any other property is an RPC method (`stub.signal(message)`).
 */
export class LocalDurableObjectNamespace {
	private readonly states = new Map<string, LocalDurableObjectState>();

	constructor(
		readonly className: string,
		private readonly cls: DurableObjectClass,
		private readonly env: () => unknown,
		private readonly onError: (error: unknown) => void,
	) {}

	idFromName(name: string): LocalDurableObjectId {
		return new LocalDurableObjectId(name, hexId(this.className, name));
	}

	idFromString(hex: string): LocalDurableObjectId {
		return new LocalDurableObjectId(undefined, hex);
	}

	newUniqueId(): LocalDurableObjectId {
		return new LocalDurableObjectId(undefined, hexId(this.className, crypto.randomUUID()));
	}

	getByName(name: string): Record<string, unknown> {
		return this.get(this.idFromName(name));
	}

	get(id: LocalDurableObjectId): Record<string, unknown> {
		const state = this.stateFor(id);
		const call = async (method: string, args: unknown[]) => {
			const instance = state.instance as DurableObjectInstance;
			const fn = instance[method];
			if (typeof fn !== "function") throw new TypeError(`${this.className}.${method} is not a function`);
			return await (fn as (...a: unknown[]) => unknown).apply(instance, args);
		};
		return new Proxy(
			{ id, name: id.name },
			{
				get: (target, prop) => {
					if (prop === "id" || prop === "name") return target[prop];
					if (prop === "then" || typeof prop === "symbol") return undefined;
					if (prop === "fetch") {
						return async (input: Request | string, init?: RequestInit) => {
							const request = input instanceof Request ? input : new Request(input, init);
							const instance = state.instance as DurableObjectInstance;
							if (!instance.fetch) throw new TypeError(`${this.className} has no fetch handler`);
							const response = await instance.fetch(request);
							const socket = (response as { webSocket?: unknown }).webSocket;
							const scope = upgradeScope.getStore();
							if (socket instanceof LocalClientSocket && scope) scope.socket = socket;
							return response;
						};
					}
					return (...args: unknown[]) => call(String(prop), args);
				},
			},
		) as unknown as Record<string, unknown>;
	}

	private stateFor(id: LocalDurableObjectId): LocalDurableObjectState {
		const key = id.toString();
		let state = this.states.get(key);
		if (!state) {
			state = new LocalDurableObjectState(id, this.onError);
			this.states.set(key, state);
			state.instance = new this.cls(state as never, this.env() as never);
		}
		return state;
	}

	close(): void {
		for (const state of this.states.values()) state.close();
		this.states.clear();
	}
}
