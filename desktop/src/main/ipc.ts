// Bridge IPC (kinema:v1:*). Every handler checks the sender first
// (ipc-security.ts): the main window's main frame on a Kinema origin.
import { realpathSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";
import { BrowserWindow, dialog, type IpcMainInvokeEvent, ipcMain, type Session, shell } from "electron";
import {
	type FileRef,
	IPC,
	type LocalWorkspace,
	type OffloadStartOptions,
	type OffloadState,
	type PresenterEvent,
	type PublishOptions,
} from "../shared/bridge.ts";
import { LOCAL_SCHEME } from "./config.ts";
import { assertTrustedSender } from "./ipc-security.ts";
import { isInside, type MediaTokens } from "./media-tokens.ts";
import type { OffloadService } from "./offload/service.ts";
import { PublishError, publishWithCli } from "./publish.ts";
import type { WorkspaceList } from "./workspaces.ts";

export type HostApi = <T = unknown>(
	method: "GET" | "POST" | "PATCH" | "DELETE",
	path: string,
	body?: unknown,
) => Promise<{ status: number; data: T }>;

export type IpcDeps = {
	session: Session;
	getWindow(): BrowserWindow | null;
	bridgeNonce: string;
	tokens: MediaTokens;
	workspaces: WorkspaceList;
	/** The local host's API, as the window's key. */
	hostApi: HostApi;
	/** Bench-hidden mode: a dialog would put a window on the user's screen, so refuse instead. */
	noDialogs?: boolean;
	/** Card offload (window.kinemaDesktop.cardOffload). */
	offload?: OffloadService;
	log(level: "info" | "warn" | "error", message: string): void;
};

/** Pages listening for presenter events, and the last event nobody was listening for. */
const presenterListeners = new Set<Electron.WebContents>();
let pendingPresent: PresenterEvent | null = null;

export function presenterListenerCount(): number {
	for (const wc of presenterListeners) if (wc.isDestroyed()) presenterListeners.delete(wc);
	return presenterListeners.size;
}

/** Sends to listening pages; with none, keeps it for the next page that subscribes. */
export function deliverPresenter(event: PresenterEvent): { delivered: boolean; listeners: number } {
	const listeners = presenterListenerCount();
	for (const wc of presenterListeners) wc.send(IPC.presenter, event);
	if (listeners === 0) pendingPresent = event;
	return { delivered: listeners > 0, listeners };
}

export function broadcastOffload(window: BrowserWindow | null, state: OffloadState): void {
	if (window && !window.isDestroyed()) window.webContents.send(IPC.offloadChanged, state);
}

export function broadcastWorkspaces(window: BrowserWindow | null, workspaces: LocalWorkspace[]): void {
	if (window && !window.isDestroyed()) window.webContents.send(IPC.workspacesChanged, workspaces);
}

/** A workspace-relative path, checked to stay inside the workspace. */
export function resolveFileRef(ref: unknown, workspaces: WorkspaceList): string {
	if (!ref || typeof ref !== "object") throw new Error("fileRef must be { workspaceId, path }");
	const { workspaceId, path } = ref as Partial<FileRef>;
	if (typeof workspaceId !== "string" || typeof path !== "string" || !path) {
		throw new Error("fileRef must be { workspaceId, path }");
	}
	const ws = workspaces.get(workspaceId);
	if (!ws) throw new Error(`no open workspace ${workspaceId}`);
	const rel = normalize(path);
	if (isAbsolute(rel) || rel === ".." || rel.startsWith("../"))
		throw new Error("path must stay inside the workspace");
	return join(ws.root, rel);
}

async function hostOk<T>(
	deps: Pick<IpcDeps, "hostApi">,
	method: "GET" | "POST" | "DELETE",
	path: string,
	body?: unknown,
): Promise<T> {
	const res = await deps.hostApi<T & { error?: { message?: string } }>(method, path, body);
	if (res.status >= 400) throw new Error(res.data?.error?.message ?? `local API ${res.status}`);
	return res.data;
}

export async function openWorkspaceAt(hostApi: HostApi, path: string): Promise<LocalWorkspace> {
	const res = await hostOk<{ workspace: LocalWorkspace }>({ hostApi }, "POST", "/local/workspaces", { path });
	return res.workspace;
}

export function registerIpc(deps: IpcDeps): void {
	const handle = <A extends unknown[], R>(
		channel: string,
		fn: (event: IpcMainInvokeEvent, ...args: A) => Promise<R> | R,
	) => {
		ipcMain.handle(channel, async (event, ...args) => {
			assertTrustedSender(event, deps.getWindow(), deps.session);
			return await fn(event, ...(args as A));
		});
	};

	handle(IPC.bridgeNonce, () => deps.bridgeNonce);

	handle(IPC.openWorkspace, async (event) => {
		if (deps.noDialogs) throw new Error("no folder picker in bench-hidden mode");
		const window = BrowserWindow.fromWebContents(event.sender);
		const options = {
			title: "Open Workspace",
			buttonLabel: "Open",
			message: "Pick a project folder. Kinema reads raws/ and output/ in place and never copies them.",
			properties: ["openDirectory" as const, "createDirectory" as const],
		};
		const picked = window
			? await dialog.showOpenDialog(window, options)
			: await dialog.showOpenDialog(options);
		const path = picked.filePaths[0];
		if (picked.canceled || !path) return null;
		return await openWorkspaceAt(deps.hostApi, path);
	});

	handle(
		IPC.listWorkspaces,
		async () => (await hostOk<{ data: LocalWorkspace[] }>(deps, "GET", "/local/workspaces")).data,
	);

	handle(IPC.closeWorkspace, async (_event, id: unknown) => {
		if (typeof id !== "string") throw new Error("id must be a string");
		await hostOk(deps, "DELETE", `/local/workspaces/${encodeURIComponent(id)}`);
	});

	handle(IPC.mediaUrl, (_event, ref: unknown) => {
		const path = resolveFileRef(ref, deps.workspaces);
		const token = deps.tokens.issue(path, { workspaceId: (ref as FileRef).workspaceId });
		return `${LOCAL_SCHEME}://media/${token}`;
	});

	handle(IPC.revealInFinder, (_event, target: unknown) => {
		const path = typeof target === "string" ? target : resolveFileRef(target, deps.workspaces);
		let real: string;
		try {
			real = realpathSync(path);
		} catch {
			throw new Error("no such file");
		}
		if (!deps.workspaces.list().some((w) => isInside(w.root, real))) {
			throw new Error("only files inside an open workspace can be revealed");
		}
		shell.showItemInFolder(real);
	});

	handle(IPC.publish, async (_event, localVideoId: unknown, options: unknown) => {
		if (typeof localVideoId !== "string" || !options || typeof options !== "object") {
			throw new Error("publish(localVideoId, { folderId, versionOf?, variant? })");
		}
		const opts = options as PublishOptions;
		const { video } = await hostOk<{
			video: { local: { absPath: string; missing: boolean } | null };
		}>(deps, "GET", `/local/videos/${encodeURIComponent(localVideoId)}`);
		if (!video.local || video.local.missing) throw new Error("This video has no local file to publish.");
		const meta = await hostOk<{ video: { title: string } }>(
			deps,
			"GET",
			`/videos/${encodeURIComponent(localVideoId)}`,
		);
		try {
			const result = await publishWithCli({
				path: video.local.absPath,
				title: meta.video.title,
				folderId: opts.folderId,
				...(opts.versionOf ? { versionOf: opts.versionOf } : {}),
				...(opts.variant ? { variant: opts.variant } : {}),
			});
			deps.log("info", `published ${localVideoId} as ${result.cloudVideoId}`);
			return result;
		} catch (error) {
			if (error instanceof PublishError) throw new Error(`${error.code}: ${error.message}`);
			throw error;
		}
	});

	const offload = deps.offload;
	if (offload) {
		const id = (value: unknown) => {
			if (typeof value !== "string" || value.length > 200) throw new Error("id must be a string");
			return value;
		};
		handle(IPC.offloadState, () => offload.state());
		handle(IPC.offloadChooseDestination, async (event) => {
			if (deps.noDialogs) throw new Error("no folder picker in bench-hidden mode");
			const window = BrowserWindow.fromWebContents(event.sender);
			const options = {
				title: "Copy the Card To",
				buttonLabel: "Choose",
				message: "Kinema copies the card into a folder named after it here, then verifies every file.",
				properties: ["openDirectory" as const, "createDirectory" as const],
			};
			const picked = window
				? await dialog.showOpenDialog(window, options)
				: await dialog.showOpenDialog(options);
			return picked.canceled ? null : (picked.filePaths[0] ?? null);
		});
		handle(IPC.offloadStart, (_event, options: unknown) => {
			if (!options || typeof options !== "object")
				throw new Error("start({ cardId, destination, cardName, folder })");
			return offload.start(options as OffloadStartOptions);
		});
		handle(IPC.offloadDismiss, (_event, cardId: unknown) => offload.dismiss(id(cardId)));
		handle(IPC.offloadCancel, (_event, jobId: unknown) => offload.cancel(id(jobId)));
		handle(IPC.offloadResume, (_event, jobId: unknown) => offload.resume(id(jobId)));
		handle(IPC.offloadRetryUploads, (_event, jobId: unknown) => offload.retryUploads(id(jobId)));
		handle(IPC.offloadEject, (_event, jobId: unknown) => offload.eject(id(jobId)));
		handle(IPC.offloadForget, (_event, jobId: unknown) => offload.forget(id(jobId)));
	}

	handle(IPC.presenterSubscribe, (event) => {
		const wc = event.sender;
		if (!presenterListeners.has(wc)) {
			presenterListeners.add(wc);
			// A full navigation (not an in-app route change) drops the page's subscription.
			const forget = () => {
				presenterListeners.delete(wc);
				wc.off("did-navigate", forget);
				wc.off("destroyed", forget);
			};
			wc.on("destroyed", forget);
			wc.on("did-navigate", forget);
		}
		const pending = pendingPresent;
		pendingPresent = null;
		return pending;
	});
}
