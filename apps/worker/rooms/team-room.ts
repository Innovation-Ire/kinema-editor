// One Durable Object per team (`idFromName(teamId)`): dashboard change signals
// (uploads, processing states, project edits). No presence; sockets only
// listen, and hibernate between signals.
import { DurableObject } from "cloudflare:workers";
import type { TeamRoomServerMessage } from "#shared/contract.ts";

/** One per team: dashboard change signals. Owned by the realtime workstream. */
export class TeamRoom extends DurableObject<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		// Client keepalive (apps/web/src/lib/realtime/socket.ts), answered without waking the DO.
		this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
	}

	override async fetch(request: Request): Promise<Response> {
		if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
			return new Response("Expected a WebSocket upgrade", { status: 426 });
		}
		const pair = new WebSocketPair();
		const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
		this.ctx.acceptWebSocket(server);
		return new Response(null, { status: 101, webSocket: client });
	}

	/** Clients send nothing but keepalives, which the auto-response handles. */
	override async webSocketMessage(): Promise<void> {}

	override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
		try {
			// 1005/1006 are reserved and cannot be sent back.
			ws.close(code === 1005 || code === 1006 ? 1000 : code, reason);
		} catch {
			// Already closed.
		}
	}

	/** RPC: fan a change signal out to every socket. Called from apps/worker/rooms/signal.ts. */
	async signal(message: TeamRoomServerMessage): Promise<void> {
		const payload = JSON.stringify(message);
		for (const ws of this.ctx.getWebSockets()) {
			try {
				ws.send(payload);
			} catch {
				// Closing socket; nothing to deliver.
			}
		}
	}
}
