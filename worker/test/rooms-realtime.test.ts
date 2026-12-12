import { env } from "cloudflare:test";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type {
	PresenceViewer,
	TeamRoomServerMessage,
	UserSummary,
	VideoRoomServerMessage,
} from "#shared/contract.ts";
import { roomsRoutes } from "../api/rooms.ts";
import { currentTeam } from "../bootstrap.ts";
import { getDb, type UserRow } from "../db/client.ts";
import { teams, videos } from "../db/schema.ts";
import type { AppEnv } from "../http.ts";
import { signalTeam, signalVideo } from "../rooms/signal.ts";
import { encodeRoomUser, ROOM_USER_HEADER } from "../rooms/video-room.ts";

type TestSocket = {
	ws: WebSocket;
	/** Resolves with the next unconsumed message (already received or future) matching `match`. */
	waitFor<T, S extends T>(match: (message: T) => message is S, timeoutMs?: number): Promise<S>;
	waitFor<T>(match: (message: T) => boolean, timeoutMs?: number): Promise<T>;
};

function openTestSocket(res: Response): TestSocket {
	expect(res.status).toBe(101);
	const ws = res.webSocket;
	if (!ws) throw new Error("response has no webSocket");
	ws.accept();
	const messages: unknown[] = [];
	const listeners = new Set<() => void>();
	let cursor = 0;
	ws.addEventListener("message", (event) => {
		if (typeof event.data !== "string" || event.data === "pong") return;
		messages.push(JSON.parse(event.data));
		for (const listener of [...listeners]) listener();
	});
	return {
		ws,
		waitFor<T>(match: (message: T) => boolean, timeoutMs = 3000) {
			return new Promise<T>((resolve, reject) => {
				const timer = setTimeout(() => {
					listeners.delete(check);
					reject(new Error(`timed out; received ${JSON.stringify(messages)}`));
				}, timeoutMs);
				function check() {
					const index = (messages as T[]).findIndex((m, i) => i >= cursor && match(m));
					if (index === -1) return;
					cursor = index + 1;
					listeners.delete(check);
					clearTimeout(timer);
					resolve(messages[index] as T);
				}
				listeners.add(check);
				check();
			});
		},
	};
}

function user(id: string): UserSummary {
	return { id, name: `User ${id}`, email: `${id}@example.com`, avatarUrl: null };
}

function connectVideo(videoId: string, who: UserSummary) {
	return env.VIDEO_ROOM.getByName(videoId).fetch("https://room/connect", {
		headers: { Upgrade: "websocket", [ROOM_USER_HEADER]: encodeRoomUser(who) },
	});
}

function connectTeam(teamId: string) {
	return env.TEAM_ROOM.getByName(teamId).fetch("https://room/connect", { headers: { Upgrade: "websocket" } });
}

type Presence = Extract<VideoRoomServerMessage, { type: "presence" }>;
const presenceWith =
	(check: (viewers: PresenceViewer[]) => boolean) =>
	(m: VideoRoomServerMessage): m is Presence =>
		m.type === "presence" && check(m.viewers);

describe("VideoRoom", () => {
	it("rejects requests that are not upgrades or have no user", async () => {
		const stub = env.VIDEO_ROOM.getByName("v-reject");
		expect((await stub.fetch("https://room/connect")).status).toBe(426);
		const noUser = await stub.fetch("https://room/connect", { headers: { Upgrade: "websocket" } });
		expect(noUser.status).toBe(400);
	});

	it("broadcasts presence on connect, playhead updates and close", async () => {
		const a = openTestSocket(await connectVideo("v-presence", user("a")));
		const first = await a.waitFor(presenceWith((v) => v.length === 1));
		expect(first.viewers[0]).toMatchObject({ user: user("a"), playheadSeconds: 0, isPlaying: false });

		const b = openTestSocket(await connectVideo("v-presence", user("b")));
		const both = await b.waitFor(presenceWith((v) => v.length === 2));
		expect(both.viewers.map((v) => v.user.id)).toEqual(["a", "b"]);
		await a.waitFor(presenceWith((v) => v.length === 2));

		b.ws.send(JSON.stringify({ type: "playhead", playheadSeconds: 42.5, isPlaying: true }));
		const moved = await a.waitFor(presenceWith((v) => v.some((x) => x.user.id === "b" && x.isPlaying)));
		expect(moved.viewers.find((v) => v.user.id === "b")).toMatchObject({
			playheadSeconds: 42.5,
			isPlaying: true,
		});

		// Malformed input is ignored, not echoed into presence.
		b.ws.send(JSON.stringify({ type: "playhead", playheadSeconds: -1, isPlaying: "yes" }));
		b.ws.send("not json");

		b.ws.close(1000, "bye");
		const after = await a.waitFor(presenceWith((v) => v.length === 1));
		expect(after.viewers[0]?.user.id).toBe("a");
	});

	it("throttles presence broadcasts to at most 4 a second and delivers the latest state", async () => {
		const res = await connectVideo("v-throttle", user("t"));
		const s = openTestSocket(res);
		await s.waitFor(presenceWith((v) => v.length === 1));
		let count = 0;
		s.ws.addEventListener("message", (e) => {
			if (typeof e.data === "string" && e.data.includes('"presence"')) count++;
		});
		for (let i = 1; i <= 20; i++) {
			s.ws.send(JSON.stringify({ type: "playhead", playheadSeconds: i, isPlaying: true }));
		}
		await s.waitFor(presenceWith((v) => v[0]?.playheadSeconds === 20));
		await new Promise((r) => setTimeout(r, 600));
		expect(count).toBeGreaterThanOrEqual(1);
		expect(count).toBeLessThanOrEqual(3);
	});

	it("answers keepalive pings", async () => {
		const res = await connectVideo("v-ping", user("p"));
		const ws = res.webSocket;
		if (!ws) throw new Error("no socket");
		ws.accept();
		const pong = new Promise<string>((resolve) => {
			ws.addEventListener("message", (e) => {
				if (e.data === "pong") resolve(e.data);
			});
		});
		ws.send("ping");
		expect(await pong).toBe("pong");
	});

	it("fans signals out to every socket in the room only", async () => {
		const a = openTestSocket(await connectVideo("v-signal", user("a")));
		const b = openTestSocket(await connectVideo("v-signal", user("b")));
		const other = openTestSocket(await connectVideo("v-other", user("c")));
		await other.waitFor(presenceWith((v) => v.length === 1));

		await signalVideo(env, "v-signal", { type: "comments.changed", videoId: "v-signal" });
		for (const s of [a, b]) {
			await s.waitFor((m: VideoRoomServerMessage) => m.type === "comments.changed");
		}
		await signalVideo(env, "v-other", { type: "video.changed", videoId: "v-other" });
		await other.waitFor((m: VideoRoomServerMessage) => m.type === "video.changed");
		await expect(
			other.waitFor((m: VideoRoomServerMessage) => m.type === "comments.changed", 200),
		).rejects.toThrow("timed out");
	});
});

describe("TeamRoom", () => {
	it("fans team signals out to connected sockets", async () => {
		const a = openTestSocket(await connectTeam("t-signal"));
		const b = openTestSocket(await connectTeam("t-signal"));
		const message: TeamRoomServerMessage = { type: "video.changed", videoId: "v1", folderId: "p1" };
		await signalTeam(env, "t-signal", message);
		for (const s of [a, b]) {
			expect(await s.waitFor((m: TeamRoomServerMessage) => m.type === "video.changed")).toEqual(message);
		}
	});

	it("rejects non-upgrades", async () => {
		expect((await env.TEAM_ROOM.getByName("t-reject").fetch("https://room/")).status).toBe(426);
	});
});

describe("rooms routes", () => {
	const testUser: UserRow = {
		id: "u-route",
		email: "route@example.com",
		name: "Route User",
		avatarUrl: null,
		role: "member",
		createdAt: 0,
		removedAt: null,
	};
	// requireUser is replaced by a stub that sets what it would set.
	const app = new Hono<AppEnv>();
	app.use(async (c, next) => {
		c.set("user", testUser);
		c.set("db", getDb(c.env));
		await next();
	});
	app.route("/api", roomsRoutes);

	async function seed() {
		const db = getDb(env);
		await db
			.insert(teams)
			.values({ id: "t-route", name: "Team", slug: "t-route", createdAt: 0 })
			.onConflictDoNothing();
		await db
			.insert(videos)
			.values({
				id: "v-route",
				projectId: "p-route",
				kind: "cut",
				title: "Cut",
				status: "ready",
				resolutionTier: "1080p",
				versionStackId: "v-route",
				versionNumber: 1,
				uploadedById: testUser.id,
				createdAt: 0,
				updatedAt: 0,
			})
			.onConflictDoNothing();
	}

	const upgrade = { Upgrade: "websocket" };

	it("requires a WebSocket upgrade", async () => {
		await seed();
		const res = await app.request("https://kinema.test/api/rooms/video/v-route", {}, env);
		expect(res.status).toBe(426);
		const team = await app.request("https://kinema.test/api/rooms/team", {}, env);
		expect(team.status).toBe(426);
	});

	it("returns 404 for unknown videos", async () => {
		const res = await app.request("https://kinema.test/api/rooms/video/nope", { headers: upgrade }, env);
		expect(res.status).toBe(404);
	});

	it("rejects cross-site handshakes", async () => {
		await seed();
		const res = await app.request(
			"https://kinema.test/api/rooms/video/v-route",
			{ headers: { ...upgrade, Origin: "https://evil.test" } },
			env,
		);
		expect(res.status).toBe(403);
	});

	it("connects to the video room as the signed-in user", async () => {
		await seed();
		const res = await app.request(
			"https://kinema.test/api/rooms/video/v-route",
			{ headers: { ...upgrade, Origin: "https://kinema.test" } },
			env,
		);
		const socket = openTestSocket(res);
		const presence = await socket.waitFor(presenceWith((v) => v.length === 1));
		expect(presence.viewers[0]?.user).toEqual({
			id: testUser.id,
			name: testUser.name,
			email: testUser.email,
			avatarUrl: null,
		});
	});

	it("connects to the caller's (implicit) team's room", async () => {
		await seed();
		const team = await currentTeam(getDb(env));
		const res = await app.request("https://kinema.test/api/rooms/team", { headers: upgrade }, env);
		const socket = openTestSocket(res);
		await signalTeam(env, team.id, { type: "team.changed", teamId: team.id });
		await socket.waitFor((m: TeamRoomServerMessage) => m.type === "team.changed");
	});
});
