// The one Kinema window: the live web app in persist:kinema, navigation
// locked to Kinema and its Access sign-in, everything else in the browser.
import { writeSync } from "node:fs";
import { join } from "node:path";
import { app, BrowserWindow, type Session, screen, shell } from "electron";
import { BENCH_HIDDEN_READY } from "./bench-hidden.ts";
import { DEV_APP_ORIGIN, START_URL, WEB_ORIGIN } from "./config.ts";
import { canNavigateInWindow, isKinemaUrl, isSafeExternalUrl } from "./navigation.ts";
import { readWindowState, type WindowState, writeWindowState } from "./window-state.ts";

export type WindowOptions = {
	session: Session;
	preload: string;
	muted: boolean;
	/**
	 * Bench-hidden mode: never shown, never focused. It renders offscreen (at the
	 * display's scale) so ready-to-show, paints and in-page timings still happen,
	 * and it opens nothing outside the app.
	 */
	hidden: boolean;
	log(level: "info" | "warn" | "error", message: string): void;
};

let current: BrowserWindow | null = null;

export function getWindow(): BrowserWindow | null {
	return current && !current.isDestroyed() ? current : null;
}

function statePath(): string {
	return join(app.getPath("userData"), "window-state.json");
}

function openExternal(url: string, opts: Pick<WindowOptions, "hidden" | "log">): void {
	// The browser would come to the front.
	if (opts.hidden) opts.log("info", `bench-hidden: not opening ${url.slice(0, 200)}`);
	else if (isSafeExternalUrl(url)) void shell.openExternal(url);
	else opts.log("warn", `refused to open ${url.slice(0, 200)}`);
}

export async function createWindow(opts: WindowOptions, initialUrl?: string): Promise<BrowserWindow> {
	const existing = getWindow();
	if (existing) {
		if (initialUrl) await existing.loadURL(initialUrl);
		return existing;
	}
	const workAreas = screen.getAllDisplays().map((d) => d.workArea);
	const saved = await readWindowState(statePath(), workAreas);
	const window = new BrowserWindow({
		...(saved?.bounds ?? { width: 1440, height: 900 }),
		// Above the web app's md breakpoint (768px), so the desktop shell and its title-bar strip always show.
		minWidth: 800,
		minHeight: 520,
		title: "Kinema",
		titleBarStyle: "hiddenInset",
		// Centred in the web shell's 36px title-bar strip (AppShell, html[data-desktop]).
		trafficLightPosition: { x: 14, y: 12 },
		backgroundColor: "#0b0b0c",
		show: false,
		// Renders while hidden, so ready-to-show fires (the default; bench-hidden mode relies on it).
		paintWhenInitiallyHidden: true,
		webPreferences: {
			...(opts.hidden
				? {
						offscreen: { deviceScaleFactor: screen.getPrimaryDisplay().scaleFactor },
						// A never-shown window would otherwise count as hidden: throttled timers, no visibility.
						backgroundThrottling: false,
					}
				: {}),
			session: opts.session,
			preload: opts.preload,
			contextIsolation: true,
			sandbox: true,
			nodeIntegration: false,
			webSecurity: true,
			navigateOnDragDrop: false,
			spellcheck: true,
			autoplayPolicy: "user-gesture-required",
			// The preload exposes the bridge on Kinema origins; a dev origin (electron . only) is passed here.
			additionalArguments: DEV_APP_ORIGIN ? [`--kinema-dev-origin=${DEV_APP_ORIGIN}`] : [],
		},
	});
	current = window;
	if (opts.muted) window.webContents.setAudioMuted(true);
	if (opts.hidden) {
		// No show(), maximize() or setFullScreen(): each of them can put the window on screen.
		window.once("ready-to-show", () => writeSync(2, `${BENCH_HIDDEN_READY}\n`));
	} else {
		if (saved?.maximized) window.maximize();
		if (saved?.fullscreen) window.setFullScreen(true);
		window.once("ready-to-show", () => window.show());
	}

	const contents = window.webContents;
	contents.on("will-navigate", (event, url) => {
		if (canNavigateInWindow(url)) return;
		event.preventDefault();
		openExternal(url, opts);
	});
	contents.on("will-redirect", (event, url) => {
		if (canNavigateInWindow(url)) return;
		event.preventDefault();
		openExternal(url, opts);
	});
	contents.on("will-frame-navigate", (event) => {
		// Subframes (Mux players, embeds) may go anywhere https; only the main frame is locked.
		if (event.isMainFrame && !canNavigateInWindow(event.url)) event.preventDefault();
	});
	contents.setWindowOpenHandler(({ url }) => {
		if (isKinemaUrl(url)) {
			void window.loadURL(url);
			return { action: "deny" };
		}
		openExternal(url, opts);
		return { action: "deny" };
	});
	contents.on("will-attach-webview", (event) => event.preventDefault());
	contents.on("render-process-gone", (_event, details) => {
		opts.log("error", `renderer gone: ${details.reason}`);
		if (details.reason !== "clean-exit") setTimeout(() => getWindow()?.reload(), 1000);
	});

	let saveTimer: ReturnType<typeof setTimeout> | null = null;
	const saveState = () => {
		if (window.isDestroyed()) return;
		const url = URL.parse(contents.getURL());
		const state: WindowState = {
			bounds: window.getNormalBounds(),
			maximized: window.isMaximized(),
			fullscreen: window.isFullScreen(),
			...(url && url.origin === WEB_ORIGIN ? { path: `${url.pathname}${url.search}${url.hash}` } : {}),
		};
		void writeWindowState(statePath(), state).catch(() => undefined);
	};
	const scheduleSave = () => {
		if (saveTimer) clearTimeout(saveTimer);
		saveTimer = setTimeout(saveState, 400);
	};
	for (const event of [
		"resize",
		"move",
		"maximize",
		"unmaximize",
		"enter-full-screen",
		"leave-full-screen",
	] as const) {
		window.on(event as "resize", scheduleSave);
	}
	// The window buttons hide in full screen; the shell drops their strip.
	const markFullScreen = () => {
		const on = window.isFullScreen();
		void contents
			.executeJavaScript(`document.documentElement.toggleAttribute("data-fullscreen", ${on})`)
			.catch(() => undefined);
	};
	window.on("enter-full-screen", markFullScreen);
	window.on("leave-full-screen", markFullScreen);
	contents.on("did-finish-load", markFullScreen);
	contents.on("did-navigate", scheduleSave);
	contents.on("did-navigate-in-page", scheduleSave);
	window.on("close", saveState);
	window.on("closed", () => {
		if (current === window) current = null;
	});

	const url = initialUrl ?? (saved?.path ? `${WEB_ORIGIN}${saved.path}` : START_URL);
	await window.loadURL(url).catch((error: Error) => opts.log("warn", `load ${url} failed: ${error.message}`));
	return window;
}
