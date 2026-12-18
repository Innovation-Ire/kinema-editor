// Kinema Desktop main process: the website in a locked-down window, plus the
// local host (the real Worker on 127.0.0.1) for workspaces on this Mac.

import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, statSync, writeSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { app, clipboard, dialog, Notification, powerMonitor, protocol, session, shell } from "electron";
import type { OffloadState, PresenterEvent } from "../shared/bridge.ts";
import type { HostReady } from "../shared/host-protocol.ts";
import { BENCH_HIDDEN_ACK, benchHiddenMode, benchOffload } from "./bench-hidden.ts";
import { API_ORIGIN, cloudVideoUrl, DEEP_LINK_PROTOCOL, KINEMA_ORIGINS, PARTITION } from "./config.ts";
import { startEditorShell } from "./editor-shell.ts";
import { HostProcess, hostDataDir } from "./host-process.ts";
import {
	broadcastOffload,
	broadcastWorkspaces,
	deliverPresenter,
	type HostApi,
	openWorkspaceAt,
	registerIpc,
} from "./ipc.ts";
import { defaultLocalJsonPath, readLocalJson, removeLocalJson, writeLocalJson } from "./local-json.ts";
import { createLocalSchemeHandler, SCHEME_PRIVILEGES } from "./local-scheme.ts";
import { MediaTokens } from "./media-tokens.ts";
import { installMenu } from "./menu.ts";
import { type DeepLink, findDeepLink, isSafeExternalUrl, parseDeepLink } from "./navigation.ts";
import { createCliRunner } from "./offload/cli-upload.ts";
import { type Notice, OffloadService } from "./offload/service.ts";
import { findTools } from "./tools.ts";
import { startUpdater } from "./updater.ts";
import { createWindow, getWindow } from "./window.ts";
import { WorkspaceList, workspaceFor, workspaceRootFor } from "./workspaces.ts";

// Bench-hidden mode (headless benchmark launches): no window, focus or Dock icon, ever.
// Decided before anything else: before the profile override, the single-instance
// lock and NSApplication's finishLaunching.
const hiddenMode = benchHiddenMode({
	env: process.env,
	argv: process.argv,
	platform: process.platform,
	defaultUserData: app.getPath("userData"),
	defaultLocalJson: join(homedir(), ".kinema", "local.json"),
});
if (hiddenMode.kind === "refuse") {
	writeSync(2, `[kinema] error bench-hidden refused: ${hiddenMode.reason}\n`);
	process.exit(78);
}
const benchHidden = hiddenMode.kind === "on";
if (benchHidden) {
	if (process.platform === "darwin") {
		// No Dock icon and no activation: an accessory app is never frontmost unless it
		// activates itself, and nothing in this mode does. Again on will-finish-launching,
		// in case NSApp did not exist yet.
		app.setActivationPolicy("accessory");
		app.dock?.hide();
		app.once("will-finish-launching", () => app.setActivationPolicy("accessory"));
	}
	// The temporary profile must not touch the login keychain (a prompt would take focus).
	app.commandLine.appendSwitch("use-mock-keychain");
	writeSync(2, `${BENCH_HIDDEN_ACK}\n`);
}

// Test and dev isolation: a separate profile (single-instance lock, cookies, local data).
if (process.env.KINEMA_DESKTOP_USER_DATA) app.setPath("userData", process.env.KINEMA_DESKTOP_USER_DATA);

/** --mute-audio (agent runs and the e2e smoke): no sound from the window, ever. */
const muted = benchHidden || process.argv.includes("--mute-audio") || process.env.KINEMA_DESKTOP_MUTE === "1";
if (muted) app.commandLine.appendSwitch("mute-audio");

protocol.registerSchemesAsPrivileged([
	SCHEME_PRIVILEGES,
	{ scheme: "kinema-editor", privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

function log(level: "info" | "warn" | "error", message: string, extra?: unknown): void {
	const line = `[kinema] ${level} ${message}${extra === undefined ? "" : ` ${JSON.stringify(extra)}`}`;
	(level === "error" ? process.stderr : process.stdout).write(`${line}\n`);
}

const pendingLinks: string[] = [];
let ready = false;

if (!app.requestSingleInstanceLock()) {
	app.quit();
} else {
	app.on("second-instance", (_event, argv) => {
		const link = findDeepLink(argv);
		if (!benchHidden && process.env.KINEMA_DESKTOP_LEGACY !== "1") {
			app.emit("activate");
			return;
		}
		if (link) void handleDeepLink(link);
		else void showWindow();
	});
	app.on("open-url", (event, url) => {
		event.preventDefault();
		if (benchHidden || process.env.KINEMA_DESKTOP_LEGACY !== "1") return;
		if (ready) void handleDeepLink(url);
		else pendingLinks.push(url);
	});
	const first = benchHidden ? null : findDeepLink(process.argv);
	if (first) pendingLinks.push(first);
	// Only the packaged app claims kinema:// (a dev run or a bench run must not take links from the installed app).
	if (app.isPackaged && !benchHidden) app.setAsDefaultProtocolClient(DEEP_LINK_PROTOCOL);
	void app.whenReady().then(start);
}

// ---------------------------------------------------------------------------

const instanceId = randomUUID();
const bridgeNonce = randomBytes(32).toString("base64url");
const tokens = new MediaTokens();
let workspaces: WorkspaceList;
let host: HostProcess;
let hostReady: HostReady | null = null;

const kinemaSession = () => session.fromPartition(PARTITION);

/** The local API as the window's key (main only; never handed to a page). */
const hostApi: HostApi = async (method, path, body) => {
	const ready = await host.whenReady();
	const response = await fetch(`http://127.0.0.1:${ready.port}/api${path}`, {
		method,
		headers: { authorization: `Bearer ${ready.windowToken}`, "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const text = await response.text();
	let data: unknown = null;
	try {
		data = text ? JSON.parse(text) : null;
	} catch {
		data = text;
	}
	return { status: response.status, data: data as never };
};

async function showWindow(url?: string) {
	const window = await createWindow(
		{
			session: kinemaSession(),
			preload: join(__dirname, "../preload/preload.cjs"),
			muted,
			hidden: benchHidden,
			log,
		},
		url,
	);
	// Bench-hidden: the window exists and renders offscreen; it is never shown or focused.
	if (benchHidden) return window;
	if (window.isMinimized()) window.restore();
	window.show();
	window.focus();
	return window;
}

function hardenSession(): void {
	const s = kinemaSession();
	const allowed = new Set(["clipboard-sanitized-write", "fullscreen", "pointerLock"]);
	s.setPermissionRequestHandler((wc, permission, callback, details) => {
		const origin = URL.parse(details.requestingUrl)?.origin ?? "";
		callback(allowed.has(permission) && KINEMA_ORIGINS.includes(origin) && !wc.isDestroyed());
	});
	s.setPermissionCheckHandler(
		(_wc, permission, requestingOrigin) =>
			allowed.has(permission) && KINEMA_ORIGINS.includes(requestingOrigin),
	);
	s.on("will-download", (event, item) => {
		// Downloads (originals, exports) go to ~/Downloads through the save dialog.
		if (!isSafeExternalUrl(item.getURL()) && !item.getURL().startsWith("blob:")) event.preventDefault();
	});
	s.protocol.handle(
		SCHEME_PRIVILEGES.scheme,
		createLocalSchemeHandler({
			tokens,
			host: async () => {
				const ready =
					hostReady ??
					(await Promise.race([
						host.whenReady(),
						new Promise<null>((r) => setTimeout(() => r(null), 20_000)),
					]));
				return ready ? { origin: `http://127.0.0.1:${ready.port}`, windowToken: ready.windowToken } : null;
			},
			bridgeNonce,
		}),
	);
}

async function onHostReady(ready: HostReady): Promise<void> {
	hostReady = ready;
	for (const root of ready.mediaRoots) tokens.addMediaRoot(root);
	const url = `http://127.0.0.1:${ready.port}`;
	const path = defaultLocalJsonPath();
	const existing = await readLocalJson(path).catch(() => ({ state: "invalid" as const }));
	if (existing.state === "live" && existing.file.pid !== process.pid) {
		log("warn", `another Kinema Desktop (pid ${existing.file.pid}) owned ${path}; taking it over`);
	}
	await writeLocalJson(
		{
			version: 1,
			url,
			port: ready.port,
			token: ready.agentToken,
			mcpUrl: `${url}/mcp`,
			pid: process.pid,
			instanceId,
			startedAt: new Date().toISOString(),
			appVersion: app.getVersion(),
		},
		path,
	);
	log("info", `local API ready at ${url} in ${ready.bootMs}ms; wrote ${path}`);
}

async function present(event: PresenterEvent): Promise<{ delivered: boolean; listeners: number }> {
	await showWindow();
	return deliverPresenter(event);
}

async function handleDeepLink(raw: string): Promise<void> {
	// Deep links can open dialogs; a bench run has no UI at all.
	if (benchHidden) return;
	const link: DeepLink | null = parseDeepLink(raw);
	if (!link) {
		log("warn", `ignored deep link ${raw.slice(0, 200)}`);
		return;
	}
	if (link.kind === "video") {
		// A local video when the local Kinema has it, otherwise the cloud one.
		const local = await hostApi("GET", `/videos/${encodeURIComponent(link.videoId)}`).catch(() => null);
		if (local?.status === 200) {
			await present({
				type: "present",
				videoId: link.videoId,
				t: null,
				range: null,
				compareWith: null,
				showCommentId: null,
				workspaceId: null,
				requestedAt: Date.now(),
			});
		} else {
			await showWindow(cloudVideoUrl(link.videoId));
		}
		return;
	}
	if (!existsSync(link.path)) {
		await dialog.showMessageBox({
			type: "warning",
			message: "Kinema couldn't find that file.",
			detail: link.path,
		});
		return;
	}
	const root = workspaceRootFor(link.path);
	const known = workspaces.list().some((w) => w.root === workspaceFor(root).root);
	if (!known) {
		const window = await showWindow();
		const answer = await dialog.showMessageBox(window, {
			type: "question",
			buttons: ["Open Workspace", "Cancel"],
			defaultId: 0,
			cancelId: 1,
			message: `Open “${root.split("/").pop()}” as a workspace?`,
			detail: `${root}\n\nKinema will index raws/ and output/ in place, and write only .kinema/workspace.json there.`,
		});
		if (answer.response !== 0) return;
	}
	await openWorkspaceAt(hostApi, root);
	if (statSync(link.path).isDirectory()) {
		await showWindow();
		return;
	}
	// Wait for the file to be indexed (size-stable), then show it.
	for (let i = 0; i < 60; i++) {
		const res = await hostApi<{ data?: { video?: { videoId?: string } }; video?: { videoId: string } }>(
			"GET",
			`/local/files?path=${encodeURIComponent(link.path)}`,
		);
		const videoId = res.status === 200 ? res.data.video?.videoId : undefined;
		if (videoId) {
			await hostApi("POST", "/local/present", { videoId });
			return;
		}
		await new Promise((r) => setTimeout(r, 1000));
	}
	await showWindow();
}

// ---------------------------------------------------------------------------
// Card offload (src/main/offload/service.ts). Off in bench-hidden mode (it
// would post notifications) and with KINEMA_DESKTOP_CARD_OFFLOAD=0. In
// bench-hidden mode, KINEMA_DESKTOP_BENCH_OFFLOAD_VOLUMES turns detection on for
// a scratch mount root only, still without notifications (bench-hidden.ts).

let offload: OffloadService | null = null;
const offloadWatching =
	!benchHidden && process.platform === "darwin" && process.env.KINEMA_DESKTOP_CARD_OFFLOAD !== "0";
const offloadUnderTest = benchOffload({ hidden: hiddenMode, env: process.env });
if (offloadUnderTest)
	writeSync(
		2,
		`[kinema] bench-hidden: card offload on ${offloadUnderTest.volumesRoot}, uploads to ${offloadUnderTest.server ?? API_ORIGIN}\n`,
	);
/** Notifications are kept referenced until closed or clicked, or a click may be lost to GC. */
const notices = new Set<Notification>();

function notify(notice: Notice): void {
	// Never in bench-hidden mode, card offload under test included: it would show on the user's screen.
	if (benchHidden || !offloadWatching || !Notification.isSupported()) return;
	const n = new Notification({ title: notice.title, body: notice.body });
	notices.add(n);
	const forget = () => notices.delete(n);
	n.on("click", () => {
		forget();
		// The prompt is already waiting in the window; bring the window up to answer it.
		void showWindow();
	});
	n.on("close", forget);
	n.show();
}

let offloadTimer: ReturnType<typeof setTimeout> | null = null;
let offloadLatest: OffloadState | null = null;
function broadcastOffloadSoon(state: OffloadState): void {
	offloadLatest = state;
	if (offloadTimer) return;
	offloadTimer = setTimeout(() => {
		offloadTimer = null;
		if (offloadLatest) broadcastOffload(getWindow(), offloadLatest);
	}, 150);
}

function ejectVolume(mountPath: string): Promise<void> {
	return new Promise((resolve, reject) => {
		execFile("/usr/sbin/diskutil", ["eject", mountPath], { timeout: 60_000 }, (error, _stdout, stderr) => {
			if (error) reject(new Error(stderr.trim() || error.message));
			else resolve();
		});
	});
}

async function startOffload(): Promise<void> {
	const runner = createCliRunner();
	const service = new OffloadService({
		dataDir: join(app.getPath("userData"), "offload"),
		// Offloaded clips go to the cloud Kinema the window shows (the remote team), never the local one
		// (outside a bench-hidden test).
		server: offloadUnderTest?.server ?? API_ORIGIN,
		...(offloadUnderTest ? { volumesRoot: offloadUnderTest.volumesRoot } : {}),
		upload: runner.upload,
		lookup: runner.lookup,
		notify,
		eject: ejectVolume,
		onChange: broadcastOffloadSoon,
		log,
	});
	await service.load();
	service.activate({ watch: offloadWatching || offloadUnderTest !== null });
	powerMonitor.on("suspend", () => service.suspend());
	powerMonitor.on("resume", () => service.wake());
	offload = service;
}

async function start(): Promise<void> {
	if (!benchHidden && process.env.KINEMA_DESKTOP_LEGACY !== "1") {
		await startEditorShell();
		return;
	}
	if (benchHidden && process.platform === "darwin") app.setActivationPolicy("accessory");
	workspaces = new WorkspaceList(join(app.getPath("userData"), "workspaces.json"));
	for (const w of await workspaces.load()) {
		try {
			tokens.addWorkspace(w.id, w.root);
		} catch (error) {
			log("warn", `workspace ${w.root} unavailable: ${(error as Error).message}`);
		}
	}
	hardenSession();

	host = new HostProcess(
		() => ({
			dataDir: hostDataDir(),
			tools: findTools(),
			workspaces: workspaces.list(),
			localEmail: process.env.KINEMA_LOCAL_EMAIL ?? `${userInfo().username}@kinema.local`,
			appVersion: app.getVersion(),
			port: Number(process.env.KINEMA_DESKTOP_PORT ?? 0),
		}),
		{
			onReady: (r) =>
				void onHostReady(r).catch((error) => log("error", "local.json write failed", String(error))),
			onWorkspacesChanged: (list) => broadcastWorkspaces(getWindow(), list),
			onRpc: async (call) => {
				switch (call.method) {
					case "issueMediaToken": {
						const token = tokens.issue(call.params.path, { directory: call.params.directory });
						return `kinema-local://media/${token}`;
					}
					case "openWorkspace": {
						const ws = workspaceFor(workspaceRootFor(call.params.path));
						await workspaces.add(ws);
						tokens.addWorkspace(ws.id, ws.root);
						return ws;
					}
					case "closeWorkspace":
						await workspaces.remove(call.params.id);
						tokens.removeWorkspace(call.params.id);
						return null;
					case "present":
						return await present(call.params);
				}
			},
			onExit: (code, willRestart) => {
				hostReady = null;
				log(willRestart ? "warn" : "info", `local host exited (${code})${willRestart ? "; restarting" : ""}`);
			},
			log,
		},
	);
	host.start();

	await startOffload().catch((error) => log("error", "card offload unavailable", String(error)));
	registerIpc({
		session: kinemaSession(),
		getWindow,
		bridgeNonce,
		tokens,
		workspaces,
		hostApi,
		noDialogs: benchHidden,
		...(offload ? { offload } : {}),
		log,
	});
	installMenu({
		openWorkspace: () => {
			void (async () => {
				const window = await showWindow();
				const picked = await dialog.showOpenDialog(window, {
					title: "Open Workspace",
					properties: ["openDirectory", "createDirectory"],
				});
				if (!picked.canceled && picked.filePaths[0]) await openWorkspaceAt(hostApi, picked.filePaths[0]);
			})().catch((error) => dialog.showErrorBox("Couldn't open the workspace", String(error)));
		},
		showWindow: () => void showWindow(),
		copyLocalApiInfo: () => {
			const r = hostReady;
			clipboard.writeText(
				r
					? `Kinema local API: http://127.0.0.1:${r.port}/api (token in ${defaultLocalJsonPath()})`
					: "Local API starting",
			);
		},
		revealLocalJson: () => shell.showItemInFolder(defaultLocalJsonPath()),
	});
	if (!benchHidden) startUpdater(log);
	await showWindow();
	ready = true;
	for (const link of pendingLinks.splice(0)) await handleDeepLink(link);

	app.on("activate", () => void showWindow());
}

// The host keeps serving agents with the window closed; ⌘Q quits everything.
app.on("window-all-closed", () => {
	if (process.platform !== "darwin") app.quit();
});

// `kill <pid>` (scripts, the e2e smoke) quits cleanly: local.json removed, host stopped.
process.on("SIGTERM", () => app.quit());

let quitting = false;
app.on("before-quit", (event) => {
	if (quitting || !host) return;
	event.preventDefault();
	quitting = true;
	void (async () => {
		offload?.stop();
		await removeLocalJson(instanceId).catch(() => false);
		await host.stop().catch(() => undefined);
		app.quit();
	})();
});
