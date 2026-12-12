// ~/.kinema/local.json: how agents and the kinema CLI find the running app's
// local API. Mode 0600 in a 0700 directory, written atomically, removed on
// quit only by the instance that wrote it. A file whose pid is gone is stale.
import { mkdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { writeFileAtomically } from "./atomic-file.ts";

export const LOCAL_JSON_VERSION = 1;

export type LocalJson = {
	version: typeof LOCAL_JSON_VERSION;
	/** Base URL of the local API: `${url}/api/...`. */
	url: string;
	port: number;
	/** Bearer token (a Kinema API key valid only on this machine's local host). */
	token: string;
	mcpUrl: string;
	pid: number;
	instanceId: string;
	startedAt: string;
	appVersion: string;
};

export function defaultLocalJsonPath(): string {
	return process.env.KINEMA_LOCAL_JSON ?? join(homedir(), ".kinema", "local.json");
}

export function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM: it exists but belongs to someone else.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

export function parseLocalJson(raw: string): LocalJson | null {
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!value || typeof value !== "object") return null;
	const v = value as Record<string, unknown>;
	if (
		v.version !== LOCAL_JSON_VERSION ||
		typeof v.url !== "string" ||
		typeof v.token !== "string" ||
		typeof v.port !== "number" ||
		typeof v.pid !== "number" ||
		typeof v.instanceId !== "string"
	) {
		return null;
	}
	return v as unknown as LocalJson;
}

export type LocalJsonState =
	| { state: "missing" }
	| { state: "invalid" }
	| { state: "stale"; file: LocalJson }
	| { state: "live"; file: LocalJson };

export async function readLocalJson(
	path = defaultLocalJsonPath(),
	alive: (pid: number) => boolean = isProcessAlive,
): Promise<LocalJsonState> {
	let raw: string;
	try {
		raw = await readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "missing" };
		throw error;
	}
	const file = parseLocalJson(raw);
	if (!file) return { state: "invalid" };
	return alive(file.pid) ? { state: "live", file } : { state: "stale", file };
}

export async function writeLocalJson(file: LocalJson, path = defaultLocalJsonPath()): Promise<void> {
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	await writeFileAtomically(path, `${JSON.stringify(file, null, "\t")}\n`);
}

/** Removes the file only if it is still ours; another instance's file is left alone. */
export async function removeLocalJson(instanceId: string, path = defaultLocalJsonPath()): Promise<boolean> {
	let raw: string;
	try {
		raw = await readFile(path, "utf8");
	} catch {
		return false;
	}
	if (parseLocalJson(raw)?.instanceId !== instanceId) return false;
	await rm(path, { force: true });
	return true;
}
