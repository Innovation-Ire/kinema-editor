// New notifications as they happen. The events stream (GET /api/events/
// stream?types=notification.created) is a same-origin EventSource, so it
// carries the browser's Cloudflare Access cookie like every other request
// (the dev identity locally); the server only sends a user their own
// notifications. Each one refreshes the inbox and the sidebar's count.
// EventSource reconnects by itself (the server ends each stream after a
// while and asks for a 1 s retry, resuming from Last-Event-ID). If the
// stream is refused outright, it falls back to polling the count every
// 60 s.
//
// In Kinema Desktop (window.kinemaDesktop, apps/desktop/BRIDGE.md) a
// notification whose `desktop` flag is set (the recipient's settings allow
// it) also shows as a system notification; clicking it opens the moment.
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { NOTIFICATIONS_KEY } from "#/lib/queries/notifications.ts";
import { isStandalone } from "#/lib/standalone.ts";
import type { Notification } from "#shared/operations/social.ts";

const STREAM = "/api/events/stream?types=notification.created";
const POLL_MS = 60_000;

type DesktopWindow = Window & { kinemaDesktop?: { version: number } };

function inDesktopApp() {
	return typeof window !== "undefined" && (window as DesktopWindow).kinemaDesktop?.version === 1;
}

/* The path (and query) of the notification's web link, on this origin. */
function localPath(link: string) {
	try {
		const url = new URL(link, window.location.origin);
		return `${url.pathname}${url.search}`;
	} catch {
		return null;
	}
}

async function showSystemNotification(notification: Notification, open: (path: string) => void) {
	if (typeof window.Notification === "undefined") return;
	let permission = window.Notification.permission;
	if (permission === "default") permission = await window.Notification.requestPermission();
	if (permission !== "granted") return;
	const shown = new window.Notification(notification.title, {
		body: notification.body,
		tag: notification.id,
	});
	shown.onclick = () => {
		window.focus();
		const path = localPath(notification.links.web);
		if (path) open(path);
		shown.close();
	};
}

export function useInboxLive(enabled: boolean) {
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const openRef = useRef((path: string) => void navigate({ to: path }));
	openRef.current = (path: string) => void navigate({ to: path });

	useEffect(() => {
		if (!enabled || typeof EventSource === "undefined") return;
		if (isStandalone() && !inDesktopApp()) return;
		const refresh = () => void queryClient.invalidateQueries({ queryKey: NOTIFICATIONS_KEY });
		let poll: number | undefined;
		const source = new EventSource(STREAM);
		source.onmessage = (message) => {
			refresh();
			if (!inDesktopApp()) return;
			try {
				const event = JSON.parse(message.data) as { data?: { notification?: Notification } };
				const notification = event.data?.notification;
				if (notification?.desktop) void showSystemNotification(notification, (path) => openRef.current(path));
			} catch {
				/* A malformed event still refreshed the inbox. */
			}
		};
		source.onerror = () => {
			/* CONNECTING means EventSource is already retrying; CLOSED means
			   the server refused the stream (signed out, no events:read). */
			if (source.readyState === EventSource.CLOSED && poll === undefined) {
				poll = window.setInterval(refresh, POLL_MS);
			}
		};
		return () => {
			source.close();
			if (poll !== undefined) window.clearInterval(poll);
		};
	}, [enabled, queryClient]);
}
