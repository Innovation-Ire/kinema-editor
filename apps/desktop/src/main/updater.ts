// Squirrel.Mac updates from a JSON feed, only when the build names one
// (KINEMA_DESKTOP_UPDATE_URL at build time). Squirrel.Mac refuses updates for
// ad-hoc signed builds, so this stays off until builds are Developer ID signed.
import { app, autoUpdater } from "electron";
import { UPDATE_URL } from "./config.ts";

export function startUpdater(log: (level: "info" | "warn", message: string) => void): void {
	if (!UPDATE_URL || !app.isPackaged) return;
	try {
		autoUpdater.setFeedURL({ url: UPDATE_URL, serverType: "json" });
	} catch (error) {
		log("warn", `updates disabled: ${error instanceof Error ? error.message : String(error)}`);
		return;
	}
	autoUpdater.on("error", (error) => log("warn", `update check failed: ${error.message}`));
	autoUpdater.on("update-downloaded", () => log("info", "update downloaded; installs on quit"));
	const check = () => {
		try {
			autoUpdater.checkForUpdates();
		} catch (error) {
			log("warn", `update check failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	};
	setTimeout(check, 30_000);
	setInterval(check, 60 * 60_000).unref();
}
