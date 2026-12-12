import { app, Menu, type MenuItemConstructorOptions, shell } from "electron";
import { APP_ORIGIN } from "./config.ts";
import { getWindow } from "./window.ts";

export type MenuActions = {
	openWorkspace(): void;
	showWindow(): void;
	copyLocalApiInfo(): void;
	revealLocalJson(): void;
};

export function installMenu(actions: MenuActions): void {
	const template: MenuItemConstructorOptions[] = [
		{
			label: app.name,
			submenu: [
				{ role: "about" },
				{ type: "separator" },
				{ role: "services" },
				{ type: "separator" },
				{ role: "hide" },
				{ role: "hideOthers" },
				{ role: "unhide" },
				{ type: "separator" },
				{ role: "quit" },
			],
		},
		{
			label: "File",
			submenu: [
				{ label: "Open Workspace…", accelerator: "CmdOrCtrl+O", click: () => actions.openWorkspace() },
				{ label: "New Window", accelerator: "CmdOrCtrl+N", click: () => actions.showWindow() },
				{ type: "separator" },
				{ role: "close" },
			],
		},
		{ role: "editMenu" },
		{
			label: "View",
			submenu: [
				{
					label: "Back",
					accelerator: "CmdOrCtrl+[",
					click: () => getWindow()?.webContents.navigationHistory.goBack(),
				},
				{
					label: "Forward",
					accelerator: "CmdOrCtrl+]",
					click: () => getWindow()?.webContents.navigationHistory.goForward(),
				},
				{ type: "separator" },
				{ role: "reload" },
				{ role: "forceReload" },
				{ role: "toggleDevTools" },
				{ type: "separator" },
				{ role: "resetZoom" },
				{ role: "zoomIn" },
				{ role: "zoomOut" },
				{ type: "separator" },
				{ role: "togglefullscreen" },
			],
		},
		{ role: "windowMenu" },
		{
			role: "help",
			submenu: [
				{ label: "Copy Local API Details", click: () => actions.copyLocalApiInfo() },
				{ label: "Show local.json in Finder", click: () => actions.revealLocalJson() },
				{ type: "separator" },
				{ label: "Open Kinema in Browser", click: () => void shell.openExternal(APP_ORIGIN) },
			],
		},
	];
	Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
