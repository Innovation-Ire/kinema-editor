// External binaries. Apps launched from Finder get a minimal PATH
// (/usr/bin:/bin:/usr/sbin:/sbin), so look in the usual install places too.
import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { HostTools } from "../shared/host-protocol.ts";

function searchDirs(): string[] {
	const home = homedir();
	const fromPath = (process.env.PATH ?? "").split(":").filter(Boolean);
	return [
		...fromPath,
		"/opt/homebrew/bin",
		"/usr/local/bin",
		join(home, ".local", "bin"),
		join(home, ".bun", "bin"),
		join(home, "bin"),
		"/usr/bin",
	];
}

export function findBinary(name: string, envOverride?: string): string | null {
	const override = envOverride ? process.env[envOverride] : undefined;
	if (override) return isExecutable(override) ? override : null;
	for (const dir of new Set(searchDirs())) {
		const candidate = join(dir, name);
		if (isExecutable(candidate)) return candidate;
	}
	return null;
}

function isExecutable(path: string): boolean {
	try {
		accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

export function findTools(): HostTools {
	return {
		ffmpeg: findBinary("ffmpeg", "KINEMA_FFMPEG"),
		ffprobe: findBinary("ffprobe", "KINEMA_FFPROBE"),
		// openai-whisper's CLI; whisper.cpp's whisper-cli needs a model path, so it is not used.
		whisper: findBinary("whisper", "KINEMA_WHISPER"),
	};
}

/** A PATH for child processes that includes where the tools live. */
export function childPath(): string {
	return [...new Set(searchDirs())].join(":");
}
