// Messages between the main process and the local host utilityProcess
// (process.parentPort on the host side, UtilityProcess.postMessage on main).
import type { LocalWorkspace, PresenterEvent } from "./bridge.ts";

export type HostTools = {
	ffmpeg: string | null;
	ffprobe: string | null;
	whisper: string | null;
};

export type HostWorkspace = { id: string; root: string; name: string };

export type HostInit = {
	type: "init";
	dataDir: string;
	tools: HostTools;
	workspaces: HostWorkspace[];
	/** Identity of the local user (comments and uploads are theirs). */
	localEmail: string;
	appVersion: string;
	/** Fixed port for tests; 0 picks a free one. */
	port: number;
};

export type MainToHost =
	| HostInit
	| { type: "workspaces"; workspaces: HostWorkspace[] }
	| { type: "rpc-result"; id: number; result?: unknown; error?: string }
	| { type: "shutdown" };

export type HostReady = {
	type: "ready";
	port: number;
	/** Bearer for agents (written to ~/.kinema/local.json). */
	agentToken: string;
	/** Bearer the window's kinema-local://api proxy injects; never leaves main. */
	windowToken: string;
	bootMs: number;
	/** Host-owned directories media tokens may point inside (HLS review copies, stored uploads). */
	mediaRoots: string[];
};

export type HostRpc =
	| { method: "issueMediaToken"; params: { path: string; directory: boolean } }
	| { method: "openWorkspace"; params: { path: string } }
	| { method: "closeWorkspace"; params: { id: string } }
	/** Resolves to { delivered, listeners }: whether a page in the window is listening (onPresenter). */
	| { method: "present"; params: PresenterEvent };

export type HostToMain =
	| HostReady
	| { type: "workspaces-changed"; workspaces: LocalWorkspace[] }
	| ({ type: "rpc"; id: number } & HostRpc)
	| { type: "log"; level: "info" | "warn" | "error"; message: string; extra?: unknown }
	| { type: "fatal"; message: string };
