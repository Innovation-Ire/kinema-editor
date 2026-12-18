// window.kinemaDesktop v1 (apps/desktop/BRIDGE.md). Exposed only on Kinema
// origins. The bridge nonce that unlocks kinema-local://api stays in this
// isolated world; page scripts never see it or the window's API key.
import { contextBridge, ipcRenderer } from "electron";
import {
	BRIDGE_VERSION,
	type CardOffloadBridge,
	type FileRef,
	IPC,
	type KinemaDesktopBridge,
	type LocalApiResponse,
	type LocalWorkspace,
	type OffloadJob,
	type OffloadState,
	type PresenterEvent,
	type PublishOptions,
} from "../shared/bridge.ts";
import { EDITOR_SETUP_URL, EDITOR_SHELL_CHANNEL, type EditorShellBridge } from "../shared/editor-shell.ts";
import { DESKTOP_ORIGINS } from "../shared/origins.ts";

// Kept in step with src/main/config.ts KINEMA_ORIGINS; main re-checks every IPC call anyway.
const ORIGINS = [DESKTOP_ORIGINS.app, DESKTOP_ORIGINS.api];
const BRIDGE_HEADER = "x-kinema-bridge";

let noncePromise: Promise<string> | null = null;
const nonce = () => {
	noncePromise ??= ipcRenderer.invoke(IPC.bridgeNonce) as Promise<string>;
	return noncePromise;
};

function apiUrl(path: string): string {
	if (typeof path !== "string" || !path.startsWith("/"))
		throw new TypeError("localApi path must start with /");
	const rest = path.startsWith("/api/") ? path.slice(4) : path;
	return `kinema-local://api${rest}`;
}

function wrap(response: Response): LocalApiResponse {
	const headers: Record<string, string> = {};
	response.headers.forEach((value, key) => {
		headers[key] = value;
	});
	let used = false;
	const once = () => {
		if (used) throw new TypeError("The body was already read");
		used = true;
	};
	return {
		ok: response.ok,
		status: response.status,
		statusText: response.statusText,
		headers,
		text: async () => {
			once();
			return await response.text();
		},
		json: async () => {
			once();
			return (await response.json()) as unknown;
		},
		arrayBuffer: async () => {
			once();
			return await response.arrayBuffer();
		},
		stream: (onChunk, onEnd) => {
			once();
			const reader = response.body?.getReader();
			const decoder = new TextDecoder();
			let stopped = false;
			void (async () => {
				try {
					while (reader && !stopped) {
						const { done, value } = await reader.read();
						if (done) break;
						onChunk(decoder.decode(value, { stream: true }));
					}
					onEnd?.(null);
				} catch (error) {
					onEnd?.(stopped ? null : String(error));
				}
			})();
			return () => {
				stopped = true;
				void reader?.cancel().catch(() => undefined);
			};
		},
	};
}

const cardOffload: CardOffloadBridge = {
	state: () => ipcRenderer.invoke(IPC.offloadState) as Promise<OffloadState>,
	onState: (callback) => {
		const listener = (_e: unknown, state: OffloadState) => callback(state);
		ipcRenderer.on(IPC.offloadChanged, listener);
		return () => {
			ipcRenderer.off(IPC.offloadChanged, listener);
		};
	},
	chooseDestination: () => ipcRenderer.invoke(IPC.offloadChooseDestination) as Promise<string | null>,
	start: (options) => ipcRenderer.invoke(IPC.offloadStart, options) as Promise<OffloadJob>,
	dismiss: (cardId) => ipcRenderer.invoke(IPC.offloadDismiss, cardId) as Promise<void>,
	cancel: (jobId) => ipcRenderer.invoke(IPC.offloadCancel, jobId) as Promise<void>,
	resume: (jobId) => ipcRenderer.invoke(IPC.offloadResume, jobId) as Promise<void>,
	retryUploads: (jobId) => ipcRenderer.invoke(IPC.offloadRetryUploads, jobId) as Promise<void>,
	eject: (jobId) => ipcRenderer.invoke(IPC.offloadEject, jobId) as Promise<void>,
	forget: (jobId) => ipcRenderer.invoke(IPC.offloadForget, jobId) as Promise<void>,
};

const bridge: KinemaDesktopBridge = {
	version: BRIDGE_VERSION,
	openWorkspace: () => ipcRenderer.invoke(IPC.openWorkspace) as Promise<LocalWorkspace | null>,
	listWorkspaces: () => ipcRenderer.invoke(IPC.listWorkspaces) as Promise<LocalWorkspace[]>,
	closeWorkspace: (id: string) => ipcRenderer.invoke(IPC.closeWorkspace, id) as Promise<void>,
	localApi: async (path, init = {}) => {
		const headers: Record<string, string> = { ...(init.headers ?? {}), [BRIDGE_HEADER]: await nonce() };
		if (init.body !== undefined && !Object.keys(headers).some((h) => h.toLowerCase() === "content-type")) {
			headers["content-type"] = "application/json";
		}
		const response = await fetch(apiUrl(path), {
			method: init.method ?? "GET",
			headers,
			body: init.body,
			credentials: "omit",
		});
		return wrap(response);
	},
	mediaUrl: (fileRef: FileRef) => ipcRenderer.invoke(IPC.mediaUrl, fileRef) as Promise<string>,
	revealInFinder: (target) => ipcRenderer.invoke(IPC.revealInFinder, target) as Promise<void>,
	onPresenter: (callback: (event: PresenterEvent) => void) => {
		const listener = (_e: unknown, event: PresenterEvent) => callback(event);
		ipcRenderer.on(IPC.presenter, listener);
		void (ipcRenderer.invoke(IPC.presenterSubscribe) as Promise<PresenterEvent | null>).then((pending) => {
			if (pending) callback(pending);
		});
		return () => {
			ipcRenderer.off(IPC.presenter, listener);
		};
	},
	onWorkspacesChanged: (callback) => {
		const listener = (_e: unknown, list: LocalWorkspace[]) => callback(list);
		ipcRenderer.on(IPC.workspacesChanged, listener);
		return () => {
			ipcRenderer.off(IPC.workspacesChanged, listener);
		};
	},
	publish: (localVideoId: string, options: PublishOptions) =>
		ipcRenderer.invoke(IPC.publish, localVideoId, options) as Promise<never>,
	cardOffload,
};

const devOrigin = process.argv
	.find((a) => a.startsWith("--kinema-dev-origin="))
	?.slice("--kinema-dev-origin=".length);
if (ORIGINS.includes(location.origin) || (devOrigin && location.origin === devOrigin)) {
	contextBridge.exposeInMainWorld("kinemaDesktop", bridge);
}

if (location.href === EDITOR_SETUP_URL) {
	const editorShell: EditorShellBridge = {
		invoke: (action, origin) => ipcRenderer.invoke(EDITOR_SHELL_CHANNEL, action, origin),
	};
	contextBridge.exposeInMainWorld("kinemaEditorShell", editorShell);
}
