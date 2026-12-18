// Live dashboard for the team: refetches folder lists, folders, videos and
// the team when another tab or the Worker (uploads, Mux) changes them.
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { QUERY_KEYS, type TeamRoomServerMessage } from "#shared/contract.ts";
import { isStandalone } from "../standalone.ts";
import { connectHostEvents } from "./host-events.ts";
import { connectReconnectingSocket, type RealtimeStatus } from "./socket.ts";

function applySignal(queryClient: QueryClient, message: TeamRoomServerMessage): void {
	const invalidate = (queryKey: readonly unknown[]) => void queryClient.invalidateQueries({ queryKey });
	switch (message.type) {
		case "folder.changed":
			// Any level may hold the folder (or did, before a move).
			invalidate(["folders"]);
			if (message.folderId) invalidate(QUERY_KEYS.folder(message.folderId));
			invalidate(["search"]);
			break;
		case "video.changed":
			invalidate(QUERY_KEYS.video(message.videoId));
			invalidate(QUERY_KEYS.folder(message.folderId));
			invalidate(["videos"]);
			invalidate(["search"]);
			break;
		case "team.changed":
			invalidate(QUERY_KEYS.team());
			invalidate(QUERY_KEYS.members());
			invalidate(QUERY_KEYS.whoami());
			break;
	}
}

/**
 * Joins the team's room while mounted (mount once, e.g. in the team layout).
 * The team is implicit; pass `enabled: false` to stay disconnected.
 */
export function useTeamRoom(enabled: boolean): { status: RealtimeStatus } {
	const queryClient = useQueryClient();
	const [status, setStatus] = useState<RealtimeStatus>("idle");

	useEffect(() => {
		if (!enabled) {
			setStatus("idle");
			return;
		}
		if (isStandalone()) {
			const events = connectHostEvents(queryClient, setStatus);
			return () => events.close();
		}
		const socket = connectReconnectingSocket({
			path: "/api/rooms/team",
			onStatus: setStatus,
			onOpen(reconnected) {
				if (!reconnected) return;
				// Signals sent while disconnected are lost: refetch everything the team shows.
				for (const queryKey of [
					["folders"],
					["folder"],
					["video"],
					["videos"],
					QUERY_KEYS.team(),
					QUERY_KEYS.members(),
					QUERY_KEYS.whoami(),
				]) {
					void queryClient.invalidateQueries({ queryKey });
				}
			},
			onMessage(data) {
				applySignal(queryClient, data as TeamRoomServerMessage);
			},
		});
		return () => socket.close();
	}, [enabled, queryClient]);

	return { status };
}
