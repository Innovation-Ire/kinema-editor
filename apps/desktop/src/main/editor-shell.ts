import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { app, BrowserWindow, dialog, ipcMain, Menu, powerMonitor, protocol, session, shell } from "electron";
import { EDITOR_SETUP_URL, EDITOR_SHELL_CHANNEL, editorServerOrigin } from "../shared/editor-shell.ts";
import { writeFileAtomically } from "./atomic-file.ts";
import { EditorProcess } from "./editor-process.ts";
import { approvedMediaRoots } from "./editor-runtime.ts";
import { editorSetupHtml, editorSetupScript } from "./editor-setup.ts";

export async function startEditorShell(): Promise<void> {
	const host = new EditorProcess();
	let setup: BrowserWindow | null = null;
	let client: BrowserWindow | null = null;
	let roots: string[] = [];
	let busy = false;
	let quitting = false;
	const settings = join(app.getPath("userData"), "editor-roots.json");
	try {
		roots = await approvedMediaRoots(JSON.parse(await readFile(settings, "utf8")));
	} catch {
		/* Disconnected drives must be selected again before indexing. */
	}
	protocol.handle("kinema-editor", (request) => {
		if (request.url === EDITOR_SETUP_URL)
			return new Response(editorSetupHtml, { headers: { "content-type": "text/html; charset=utf-8" } });
		if (request.url === `${EDITOR_SETUP_URL}app.js`)
			return new Response(editorSetupScript, { headers: { "content-type": "text/javascript" } });
		return new Response("Not found", { status: 404 });
	});
	const showSetup = async () => {
		if (setup && !setup.isDestroyed()) {
			setup.show();
			setup.focus();
			return;
		}
		setup = new BrowserWindow({
			width: 820,
			height: 820,
			minWidth: 680,
			minHeight: 600,
			backgroundColor: "#0b0b0c",
			webPreferences: {
				preload: join(__dirname, "../preload/preload.cjs"),
				sandbox: true,
				contextIsolation: true,
				nodeIntegration: false,
				webSecurity: true,
			},
		});
		setup.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
		setup.webContents.on("will-navigate", (event) => event.preventDefault());
		setup.webContents.on("will-attach-webview", (event) => event.preventDefault());
		await setup.loadURL(EDITOR_SETUP_URL);
	};
	const openClient = async (origin: string) => {
		if (client && !client.isDestroyed()) client.destroy();
		const partition = `persist:editor-${createHash("sha256").update(origin).digest("hex").slice(0, 24)}`;
		const deviceSession = session.fromPartition(partition);
		deviceSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
		deviceSession.setPermissionCheckHandler(() => false);
		client = new BrowserWindow({
			width: 1440,
			height: 900,
			minWidth: 800,
			minHeight: 520,
			backgroundColor: "#0b0b0c",
			webPreferences: {
				session: deviceSession,
				sandbox: true,
				contextIsolation: true,
				nodeIntegration: false,
				webSecurity: true,
				navigateOnDragDrop: false,
			},
		});
		const contents = client.webContents;
		const sameOrigin = (url: string) => {
			try {
				return new URL(url).origin === origin;
			} catch {
				return false;
			}
		};
		contents.on("will-navigate", (event, url) => {
			if (!sameOrigin(url)) event.preventDefault();
		});
		contents.on("will-redirect", (event, url) => {
			if (!sameOrigin(url)) event.preventDefault();
		});
		contents.on("will-frame-navigate", (event) => {
			if (!sameOrigin(event.url)) event.preventDefault();
		});
		contents.on("will-attach-webview", (event) => event.preventDefault());
		contents.setWindowOpenHandler(({ url }) => {
			if (sameOrigin(url)) void client?.loadURL(url);
			else if (URL.canParse(url) && new URL(url).protocol === "https:") void shell.openExternal(url);
			return { action: "deny" };
		});
		await client.loadURL(origin);
	};
	ipcMain.handle(EDITOR_SHELL_CHANNEL, async (event, action: unknown, address: unknown) => {
		if (
			!setup ||
			setup.isDestroyed() ||
			event.sender !== setup.webContents ||
			!event.senderFrame ||
			event.senderFrame !== event.sender.mainFrame ||
			event.senderFrame.url !== EDITOR_SETUP_URL
		)
			throw new Error("Untrusted editor shell sender.");
		if (action === "state") return { roots, ...(host.origin ? { origin: host.origin } : {}) };
		if (busy) throw new Error("Wait for the current host operation to finish.");
		busy = true;
		try {
			if (action === "roots") {
				if (host.origin) throw new Error("Stop hosting before changing approved folders.");
				const picked = await dialog.showOpenDialog(setup, {
					title: "Choose host media roots",
					properties: ["openDirectory", "multiSelections"],
				});
				if (!picked.canceled) {
					roots = await approvedMediaRoots(picked.filePaths);
					await mkdir(app.getPath("userData"), { recursive: true });
					await writeFileAtomically(settings, JSON.stringify(roots));
				}
				return { roots };
			}
			if (action === "connect") {
				if (host.origin) throw new Error("Stop hosting before connecting to another server.");
				const origin = editorServerOrigin(address);
				await openClient(origin);
				return { origin };
			}
			if (action === "host") {
				const origin = await host.start(roots);
				await openClient(origin);
				return { origin };
			}
			if (action === "stop") {
				if (
					host.origin &&
					(
						await dialog.showMessageBox(setup, {
							type: "warning",
							message: "Stop hosting?",
							detail: "Running work pauses and other devices disconnect. Saved projects remain on disk.",
							buttons: ["Keep hosting", "Stop hosting"],
							cancelId: 0,
						})
					).response !== 1
				)
					return { origin: host.origin };
				await host.stop();
				return {};
			}
			throw new Error("Unknown shell action.");
		} finally {
			busy = false;
		}
	});
	host.onFailure = (message) => {
		void (async () => {
			try {
				await host.stop();
			} catch {
				message += " The private database could not stop cleanly; retry Stop hosting before restarting.";
			}
			await showSetup();
			dialog.showErrorBox("Hosting interrupted", message);
		})();
	};
	powerMonitor.on("suspend", () => {
		if (host.origin) console.warn("[kinema] Mac sleeping: hosted sessions and jobs may be interrupted.");
	});
	powerMonitor.on("resume", () => {
		if (host.origin)
			void fetch(`${host.origin}/health`, { signal: AbortSignal.timeout(5000) })
				.then((response) => {
					if (!response.ok) throw new Error("unhealthy");
				})
				.catch(() =>
					host.onFailure("The host did not recover after sleep. Restart hosting to resume saved work."),
				);
	});
	app.on("activate", () => {
		if (client && !client.isDestroyed()) client.show();
		else void showSetup();
	});
	app.on("before-quit", (event) => {
		if (quitting) return;
		event.preventDefault();
		if (busy) return;
		busy = true;
		void (async () => {
			try {
				if (
					host.origin &&
					(
						await dialog.showMessageBox({
							type: "warning",
							message: "Quit Kinema and stop hosting?",
							detail:
								"Other devices disconnect and running jobs pause. Close the window instead to keep hosting.",
							buttons: ["Keep hosting", "Quit and stop"],
							cancelId: 0,
						})
					).response !== 1
				)
					return;
				await host.stop();
				quitting = true;
				app.quit();
			} catch {
				dialog.showErrorBox(
					"Could not stop hosting",
					"The database did not shut down cleanly. Retry quitting; do not delete its data directory.",
				);
			} finally {
				busy = false;
			}
		})();
	});
	Menu.setApplicationMenu(
		Menu.buildFromTemplate([
			{
				label: "Kinema",
				submenu: [{ label: "Host / Connect…", click: () => void showSetup() }, { role: "quit" }],
			},
			{ role: "editMenu" },
			{ role: "viewMenu" },
			{ role: "windowMenu" },
		]),
	);
	await showSetup();
}
