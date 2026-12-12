// One Durable Object per video (`idFromName(videoId)`): who is watching and
// where their playhead is, plus change signals for the video page.
//
// Presence lives only in WebSocket attachments, so it survives hibernation
// without touching storage. Lawn kept the same data in `@convex-dev/presence`
// with 15s heartbeats (pingdotgg/lawn, MIT: convex/videoPresence.ts); here the
// socket itself is the session, and a closed socket is a disconnect.
import { DurableObject } from "cloudflare:workers";
import type {
	PresenceViewer,
	UserSummary,
	VideoRoomClientMessage,
	VideoRoomServerMessage,
} from "#shared/contract.ts";

/** Set by apps/worker/api/rooms.ts on the forwarded upgrade request; never read from a browser. */
export const ROOM_USER_HEADER = "x-kinema-room-user";

/** Text frame the client sends to keep the socket alive; answered without waking the DO. */
const PING = "ping";
const PONG = "pong";

/** At most 4 presence broadcasts per second per room. */
const PRESENCE_MIN_INTERVAL_MS = 250;
/** A socket silent (no message, no ping) for this long is treated as gone. */
const STALE_AFTER_MS = 90_000;
const MAX_MESSAGE_LENGTH = 1024;

type Attachment = {
	connectionId: string;
	user: UserSummary;
	playheadSeconds: number;
	isPlaying: boolean;
	lastSeenAt: number;
	connectedAt: number;
};

export function encodeRoomUser(user: UserSummary): string {
	return encodeURIComponent(JSON.stringify(user));
}

/** Parses the forwarded user header. Fields are capped so an attachment stays far below 16 KB. */
export function decodeRoomUser(value: string | null): UserSummary | null {
	if (!value) return null;
	try {
		const raw = JSON.parse(decodeURIComponent(value)) as Partial<UserSummary>;
		if (typeof raw.id !== "string" || typeof raw.name !== "string" || typeof raw.email !== "string") {
			return null;
		}
		return {
			id: raw.id.slice(0, 200),
			name: raw.name.slice(0, 200),
			email: raw.email.slice(0, 320),
			avatarUrl: typeof raw.avatarUrl === "string" ? raw.avatarUrl.slice(0, 2048) : null,
		};
	} catch {
		return null;
	}
}

function parseClientMessage(message: string | ArrayBuffer): VideoRoomClientMessage | null {
	if (typeof message !== "string" || message.length > MAX_MESSAGE_LENGTH) return null;
	try {
		const data = JSON.parse(message) as Partial<VideoRoomClientMessage>;
		if (
			data.type !== "playhead" ||
			typeof data.playheadSeconds !== "number" ||
			!Number.isFinite(data.playheadSeconds) ||
			data.playheadSeconds < 0 ||
			typeof data.isPlaying !== "boolean"
		) {
			return null;
		}
		return { type: "playhead", playheadSeconds: data.playheadSeconds, isPlaying: data.isPlaying };
	} catch {
		return null;
	}
}

function trySend(ws: WebSocket, payload: string): void {
	try {
		ws.send(payload);
	} catch {
		// The socket is closing; webSocketClose will update presence.
	}
}

function tryClose(ws: WebSocket, code: number, reason: string): void {
	try {
		ws.close(code, reason);
	} catch {
		// Already closed.
	}
}

/** One per video: presence and change signals. Owned by the realtime workstream. */
export class VideoRoom extends DurableObject<Env> {
	/** In memory only: after hibernation the next broadcast just goes out immediately. */
	private lastPresenceAt = 0;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
	}

	override async fetch(request: Request): Promise<Response> {
		if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
			return new Response("Expected a WebSocket upgrade", { status: 426 });
		}
		const user = decodeRoomUser(request.headers.get(ROOM_USER_HEADER));
		if (!user) return new Response("Missing room user", { status: 400 });

		const pair = new WebSocketPair();
		const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
		this.ctx.acceptWebSocket(server);
		const now = Date.now();
		const attachment: Attachment = {
			connectionId: crypto.randomUUID(),
			user,
			playheadSeconds: 0,
			isPlaying: false,
			lastSeenAt: now,
			connectedAt: now,
		};
		server.serializeAttachment(attachment);
		await this.schedulePresence();
		return new Response(null, { status: 101, webSocket: client });
	}

	override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
		const attachment = ws.deserializeAttachment() as Attachment | null;
		if (!attachment) return;
		const parsed = parseClientMessage(message);
		attachment.lastSeenAt = Date.now();
		if (parsed) {
			attachment.playheadSeconds = parsed.playheadSeconds;
			attachment.isPlaying = parsed.isPlaying;
		}
		ws.serializeAttachment(attachment);
		if (parsed) await this.schedulePresence();
	}

	override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
		// 1005/1006 are reserved and cannot be sent back.
		tryClose(ws, code === 1005 || code === 1006 ? 1000 : code, reason);
		await this.schedulePresence();
	}

	override async webSocketError(ws: WebSocket): Promise<void> {
		tryClose(ws, 1011, "error");
		await this.schedulePresence();
	}

	override async alarm(): Promise<void> {
		this.broadcastPresence();
	}

	/** RPC: fan a change signal out to every socket. Called from apps/worker/rooms/signal.ts. */
	async signal(message: VideoRoomServerMessage): Promise<void> {
		const payload = JSON.stringify(message);
		for (const ws of this.ctx.getWebSockets()) trySend(ws, payload);
	}

	/** Broadcasts now, or when the throttle window ends (via an alarm, so the DO can still hibernate). */
	private async schedulePresence(): Promise<void> {
		const nextAllowed = this.lastPresenceAt + PRESENCE_MIN_INTERVAL_MS;
		if (Date.now() >= nextAllowed) {
			this.broadcastPresence();
			return;
		}
		if ((await this.ctx.storage.getAlarm()) === null) {
			await this.ctx.storage.setAlarm(nextAllowed);
		}
	}

	private broadcastPresence(): void {
		const now = Date.now();
		this.lastPresenceAt = now;
		const open: { ws: WebSocket; attachment: Attachment }[] = [];
		for (const ws of this.ctx.getWebSockets()) {
			if (ws.readyState !== WebSocket.READY_STATE_OPEN) continue;
			const attachment = ws.deserializeAttachment() as Attachment | null;
			if (!attachment) continue;
			const lastPing = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0;
			if (now - Math.max(attachment.lastSeenAt, lastPing) > STALE_AFTER_MS) {
				tryClose(ws, 1001, "stale");
				continue;
			}
			open.push({ ws, attachment });
		}
		open.sort((a, b) => a.attachment.connectedAt - b.attachment.connectedAt);
		const viewers: PresenceViewer[] = open.map(({ attachment }) => ({
			connectionId: attachment.connectionId,
			user: attachment.user,
			playheadSeconds: attachment.playheadSeconds,
			isPlaying: attachment.isPlaying,
		}));
		const payload = JSON.stringify({ type: "presence", viewers } satisfies VideoRoomServerMessage);
		for (const { ws } of open) trySend(ws, payload);
	}
}
