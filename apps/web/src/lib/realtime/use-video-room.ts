// Live state for a video page: who else is watching (with their playheads),
// and refetches when the video or its comments change. Replaces lawn's
// useVideoPresence heartbeat hook (pingdotgg/lawn, MIT: src/lib/useVideoPresence.ts).
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { commentsKey } from "#/lib/queries/comments.ts";
import { reactionsKey } from "#/lib/queries/social.ts";
import {
	type PresenceViewer,
	QUERY_KEYS,
	type VideoRoomClientMessage,
	type VideoRoomServerMessage,
} from "#shared/contract.ts";
import { isStandalone } from "../standalone.ts";
import { connectHostEvents } from "./host-events.ts";
import { connectReconnectingSocket, type RealtimeStatus, type ReconnectingSocket } from "./socket.ts";

/** While playing, the playhead goes out at most once a second; play/pause goes out at once. */
const PLAYHEAD_INTERVAL_MS = 1000;

export type VideoRoomState = { viewers: PresenceViewer[]; status: RealtimeStatus };

/**
 * Joins the video's room while mounted. `viewers` includes this tab's own
 * connection (match on `user.id` from the `me` query to hide it).
 * Pass `null` for `videoId` to stay disconnected.
 */
export function useVideoRoom(
	videoId: string | null | undefined,
	playback: { playheadSeconds: number; isPlaying: boolean },
): VideoRoomState {
	const queryClient = useQueryClient();
	const [viewers, setViewers] = useState<PresenceViewer[]>([]);
	const [status, setStatus] = useState<RealtimeStatus>("idle");
	const socketRef = useRef<ReconnectingSocket | null>(null);
	const latest = useRef(playback);
	latest.current = playback;
	const sent = useRef<{ at: number; isPlaying: boolean; playheadSeconds: number } | null>(null);
	const trailing = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

	const sendPlayhead = useRef(() => {
		clearTimeout(trailing.current);
		trailing.current = undefined;
		const { playheadSeconds, isPlaying } = latest.current;
		const message: VideoRoomClientMessage = {
			type: "playhead",
			playheadSeconds: Math.max(0, Number.isFinite(playheadSeconds) ? playheadSeconds : 0),
			isPlaying,
		};
		socketRef.current?.send(JSON.stringify(message));
		sent.current = { at: Date.now(), isPlaying, playheadSeconds: message.playheadSeconds };
	}).current;

	useEffect(() => {
		if (!videoId) {
			setStatus("idle");
			setViewers([]);
			return;
		}
		if (isStandalone()) {
			setViewers([]);
			const events = connectHostEvents(queryClient, setStatus, videoId);
			return () => events.close();
		}
		const socket = connectReconnectingSocket({
			path: `/api/rooms/video/${encodeURIComponent(videoId)}`,
			onStatus: setStatus,
			onOpen(reconnected) {
				sendPlayhead();
				if (reconnected) {
					void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.video(videoId) });
					void queryClient.invalidateQueries({ queryKey: commentsKey(videoId) });
				}
			},
			onMessage(data) {
				const message = data as VideoRoomServerMessage;
				switch (message.type) {
					case "presence":
						setViewers(message.viewers);
						break;
					case "video.changed":
						void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.video(message.videoId) });
						void queryClient.invalidateQueries({ queryKey: ["transcript", message.videoId] });
						break;
					case "comments.changed":
						void queryClient.invalidateQueries({ queryKey: commentsKey(message.videoId) });
						// Reactions ride on the same signal.
						void queryClient.invalidateQueries({ queryKey: reactionsKey(message.videoId) });
						// Comment counts live on the video.
						void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.video(message.videoId) });
						break;
				}
			},
		});
		socketRef.current = socket;
		return () => {
			socket.close();
			socketRef.current = null;
			clearTimeout(trailing.current);
			trailing.current = undefined;
			sent.current = null;
			setViewers([]);
		};
	}, [videoId, queryClient, sendPlayhead]);

	const { playheadSeconds, isPlaying } = playback;
	useEffect(() => {
		const last = sent.current;
		if (!last) return; // Not open yet; onOpen sends the current state.
		if (last.isPlaying !== isPlaying) {
			sendPlayhead();
			return;
		}
		if (Math.abs(last.playheadSeconds - playheadSeconds) < 0.25 || trailing.current) return;
		const wait = last.at + PLAYHEAD_INTERVAL_MS - Date.now();
		if (wait <= 0) sendPlayhead();
		else trailing.current = setTimeout(sendPlayhead, wait);
	}, [playheadSeconds, isPlaying, sendPlayhead]);

	return { viewers, status };
}
