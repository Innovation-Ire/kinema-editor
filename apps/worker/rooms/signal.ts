// Fan-out of realtime signals. Called by API handlers AFTER the D1 write
// commits. Owned by the realtime workstream; the signatures are fixed.
import type { TeamRoomServerMessage, VideoRoomServerMessage } from "#shared/contract.ts";
import type { TeamRoom } from "./team-room.ts";
import type { VideoRoom } from "./video-room.ts";

/** Broadcast to everyone on a video page. Never throws (logs and continues). */
export async function signalVideo(env: Env, videoId: string, message: VideoRoomServerMessage): Promise<void> {
	try {
		const rooms = env.VIDEO_ROOM as DurableObjectNamespace<VideoRoom>;
		await rooms.getByName(videoId).signal(message);
	} catch (error) {
		console.warn("realtime: video signal failed", { videoId, type: message.type, error });
	}
}

/** Broadcast to everyone on any page of a team (dashboard, project lists). Never throws. */
export async function signalTeam(env: Env, teamId: string, message: TeamRoomServerMessage): Promise<void> {
	try {
		const rooms = env.TEAM_ROOM as DurableObjectNamespace<TeamRoom>;
		await rooms.getByName(teamId).signal(message);
	} catch (error) {
		console.warn("realtime: team signal failed", { teamId, type: message.type, error });
	}
}
