// WebSocket upgrades into the realtime Durable Objects. requireUser has already
// run (apps/worker/app.ts); the DO trusts the user header set here because only this
// Worker can reach it. API keys reach these through enforce.ts like any route:
// rooms.video checks the video against the key's folders and kinds, and
// rooms.team (team-wide, unfiltered) refuses constrained keys.
import { eq } from "drizzle-orm";
import type { Context } from "hono";
import { Hono } from "hono";
import { currentTeam } from "../bootstrap.ts";
import { videos } from "../db/schema.ts";
import { type AppEnv, apiError } from "../http.ts";
import { encodeRoomUser, ROOM_USER_HEADER } from "../rooms/video-room.ts";

export const roomsRoutes = new Hono<AppEnv>();

/** Rejects non-upgrades and cross-site handshakes (browsers send Access cookies with WebSockets). */
function checkUpgrade(c: Context<AppEnv>): void {
	if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
		apiError(426, "upgrade_required", "Expected a WebSocket upgrade.");
	}
	const origin = c.req.header("Origin");
	if (origin && URL.parse(origin)?.host !== new URL(c.req.url).host) {
		apiError(403, "forbidden", "Cross-site WebSocket connections are not allowed.");
	}
}

function forwardUpgrade(c: Context<AppEnv>): Request {
	const user = c.get("user");
	return new Request(c.req.url, {
		headers: {
			Upgrade: "websocket",
			[ROOM_USER_HEADER]: encodeRoomUser({
				id: user.id,
				name: user.name,
				email: user.email,
				avatarUrl: user.avatarUrl,
			}),
		},
	});
}

roomsRoutes.get("/rooms/video/:videoId", async (c) => {
	checkUpgrade(c);
	const videoId = c.req.param("videoId");
	const video = await c.get("db").select({ id: videos.id }).from(videos).where(eq(videos.id, videoId)).get();
	if (!video) apiError(404, "not_found", "Video not found.");
	return c.env.VIDEO_ROOM.getByName(videoId).fetch(forwardUpgrade(c));
});

/** The team is implicit: the caller's team's room. */
roomsRoutes.get("/rooms/team", async (c) => {
	checkUpgrade(c);
	const team = await currentTeam(c.get("db"));
	return c.env.TEAM_ROOM.getByName(team.id).fetch(forwardUpgrade(c));
});
