// Every bridge IPC handler starts here: the sender must be the main window's
// main frame, in the persist:kinema session, showing a Kinema origin. Typed
// against a minimal shape so test/ipc-security.test.ts runs without Electron.
import { isKinemaUrl } from "./navigation.ts";

type FrameLike = { url: string };
type WebContentsLike = { isDestroyed(): boolean; mainFrame: FrameLike; session: unknown };
export type IpcEventLike = { sender: WebContentsLike; senderFrame: FrameLike | null };
export type WindowLike = { isDestroyed(): boolean; webContents: WebContentsLike };

export class UntrustedSenderError extends Error {
	constructor() {
		super("Rejected untrusted Kinema IPC sender");
		this.name = "UntrustedSenderError";
	}
}

export function isTrustedSender(event: IpcEventLike, window: WindowLike | null, session: unknown): boolean {
	const frame = event.senderFrame;
	return (
		!!window &&
		!window.isDestroyed() &&
		!window.webContents.isDestroyed() &&
		event.sender === window.webContents &&
		event.sender.session === session &&
		!!frame &&
		frame === event.sender.mainFrame &&
		isKinemaUrl(frame.url)
	);
}

export function assertTrustedSender(event: IpcEventLike, window: WindowLike | null, session: unknown): void {
	if (!isTrustedSender(event, window, session)) throw new UntrustedSenderError();
}
