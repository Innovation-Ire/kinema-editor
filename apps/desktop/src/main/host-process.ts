// Starts the local host (src/host/host.ts) in a utilityProcess and speaks
// src/shared/host-protocol.ts with it. Restarts it once if it dies.
import { join } from "node:path";
import { app, type UtilityProcess, utilityProcess } from "electron";
import type { LocalWorkspace } from "../shared/bridge.ts";
import type {
	HostInit,
	HostReady,
	HostRpc,
	HostToMain,
	HostWorkspace,
	MainToHost,
} from "../shared/host-protocol.ts";

export type HostHandlers = {
	onReady(ready: HostReady): void;
	onWorkspacesChanged(workspaces: LocalWorkspace[]): void;
	onRpc(call: HostRpc): Promise<unknown>;
	onExit(code: number, willRestart: boolean): void;
	log(level: "info" | "warn" | "error", message: string, extra?: unknown): void;
};

export class HostProcess {
	private child: UtilityProcess | null = null;
	private ready: HostReady | null = null;
	private restarts = 0;
	private stopping = false;
	private readyWaiters: ((ready: HostReady) => void)[] = [];

	constructor(
		private readonly init: () => Omit<HostInit, "type">,
		private readonly handlers: HostHandlers,
	) {}

	start(): void {
		const entry = join(__dirname, "../host/host.cjs");
		const env: Record<string, string> = {};
		for (const [k, v] of Object.entries(process.env))
			if (v !== undefined && k !== "ELECTRON_RUN_AS_NODE") env[k] = v;
		const child = utilityProcess.fork(entry, [], { serviceName: "Kinema Local Host", stdio: "pipe", env });
		this.child = child;
		child.stdout?.on("data", (d: Buffer) => this.handlers.log("info", `[host] ${String(d).trimEnd()}`));
		child.stderr?.on("data", (d: Buffer) => this.handlers.log("warn", `[host] ${String(d).trimEnd()}`));
		child.on("message", (message: HostToMain) => void this.onMessage(message));
		child.on("exit", (code) => {
			this.child = null;
			this.ready = null;
			const willRestart = !this.stopping && this.restarts < 3;
			this.handlers.onExit(code, willRestart);
			if (willRestart) {
				this.restarts++;
				setTimeout(() => this.start(), 500 * this.restarts);
			}
		});
		this.post({ type: "init", ...this.init() });
	}

	private async onMessage(message: HostToMain): Promise<void> {
		switch (message.type) {
			case "ready":
				this.ready = message;
				this.handlers.onReady(message);
				for (const waiter of this.readyWaiters.splice(0)) waiter(message);
				return;
			case "workspaces-changed":
				this.handlers.onWorkspacesChanged(message.workspaces);
				return;
			case "log":
				this.handlers.log(message.level, message.message, message.extra);
				return;
			case "fatal":
				this.handlers.log("error", `local host failed: ${message.message}`);
				return;
			case "rpc": {
				const { id, type: _type, ...call } = message;
				try {
					const result = await this.handlers.onRpc(call as HostRpc);
					this.post({ type: "rpc-result", id, result });
				} catch (error) {
					this.post({
						type: "rpc-result",
						id,
						error: error instanceof Error ? error.message : String(error),
					});
				}
				return;
			}
		}
	}

	post(message: MainToHost): void {
		this.child?.postMessage(message);
	}

	setWorkspaces(workspaces: HostWorkspace[]): void {
		this.post({ type: "workspaces", workspaces });
	}

	current(): HostReady | null {
		return this.ready;
	}

	whenReady(): Promise<HostReady> {
		if (this.ready) return Promise.resolve(this.ready);
		return new Promise((resolve) => this.readyWaiters.push(resolve));
	}

	async stop(): Promise<void> {
		this.stopping = true;
		const child = this.child;
		if (!child) return;
		await new Promise<void>((resolve) => {
			const timer = setTimeout(() => {
				child.kill();
				resolve();
			}, 5000);
			child.once("exit", () => {
				clearTimeout(timer);
				resolve();
			});
			this.post({ type: "shutdown" });
		});
	}
}

export function hostDataDir(): string {
	return process.env.KINEMA_DESKTOP_DATA_DIR ?? join(app.getPath("userData"), "local");
}
