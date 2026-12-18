import { focusManager, type QueryClient } from "@tanstack/react-query";
import { type KinemaEvent, kinemaEventSchema } from "#shared/api.ts";
import { QUERY_KEYS } from "#shared/contract.ts";
import { goToHostLogin, hostSession } from "../standalone.ts";
import type { RealtimeStatus } from "./socket.ts";

export function invalidateHostEvent(client: QueryClient, event: KinemaEvent) {
	const invalidate = (queryKey: readonly unknown[]) => void client.invalidateQueries({ queryKey });
	const { type, videoId, folderId } = event;
	if (videoId) {
		invalidate(QUERY_KEYS.video(videoId));
		invalidate(["videos"]);
		if (type.startsWith("comment.")) {
			invalidate(QUERY_KEYS.comments(`video=${videoId}`));
			invalidate(["reactions", videoId]);
			invalidate(["attachments", videoId]);
		}
		if (type.startsWith("video.")) invalidate(["transcript", videoId]);
	}
	if (folderId) invalidate(QUERY_KEYS.folder(folderId));
	if (type.startsWith("folder.") || type.startsWith("video.")) {
		invalidate(["folders"]);
		invalidate(["search"]);
	}
	if (type.startsWith("member.") || type.startsWith("team.")) {
		invalidate(QUERY_KEYS.team());
		invalidate(QUERY_KEYS.members());
		invalidate(QUERY_KEYS.whoami());
		invalidate(["invites"]);
	}
	if (type.startsWith("select.")) invalidate(["selects"]);
	if (type.startsWith("stringout.")) invalidate(["stringouts"]);
	if (type.startsWith("collection.")) invalidate(["collections"]);
	if (type.startsWith("notification.")) invalidate(["notifications"]);
}

export function connectHostEvents(
	client: QueryClient,
	onStatus: (status: RealtimeStatus) => void,
	videoId?: string,
) {
	let stream: ReturnType<typeof openHostStream> | undefined;
	const update = (visible: boolean) => {
		if (visible) {
			stream ??= openHostStream(client, onStatus, videoId);
			return;
		}
		stream?.close();
		stream = undefined;
		onStatus("idle");
	};
	const unsubscribe = focusManager.subscribe(update);
	update(focusManager.isFocused());
	return {
		close() {
			unsubscribe();
			stream?.close();
		},
	};
}

function openHostStream(client: QueryClient, onStatus: (status: RealtimeStatus) => void, videoId?: string) {
	const source = new EventSource(
		`/api/events/stream${videoId ? `?video=${encodeURIComponent(videoId)}` : ""}`,
	);
	let closed = false;
	let checking = false;
	const abort = new AbortController();
	onStatus("connecting");
	source.onopen = () => {
		if (closed) return;
		onStatus("open");
		// Also closes the initial query/stream race and repairs any retention gap.
		void client.invalidateQueries({ type: "active" });
	};
	source.onmessage = (message) => {
		if (closed) return;
		try {
			const result = kinemaEventSchema.safeParse(JSON.parse(message.data));
			if (result.success && (!videoId || result.data.videoId === videoId))
				invalidateHostEvent(client, result.data);
		} catch {
			/* Ignore malformed data, never interpret it as playback state. */
		}
	};
	source.onerror = () => {
		if (closed) return;
		onStatus("reconnecting");
		if (checking) return;
		checking = true;
		void hostSession(abort.signal)
			.then((session) => {
				if (closed || session.user) return;
				source.close();
				closed = true;
				onStatus("idle");
				client.clear();
				goToHostLogin();
			})
			.catch(() => {
				/* Network failures use EventSource's retry, not a login redirect. */
			})
			.finally(() => {
				checking = false;
			});
	};
	return {
		close() {
			closed = true;
			abort.abort();
			source.close();
		},
	};
}
