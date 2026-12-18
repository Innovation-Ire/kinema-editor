import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { chmod, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { app, type UtilityProcess, utilityProcess } from "electron";
import { PrivatePostgres } from "../../../host/src/db/private-postgres.ts";
import { writeFileAtomically } from "./atomic-file.ts";
import {
	approvedMediaRoots,
	checkEditorRuntime,
	editorRuntimePaths,
	freeLoopbackPort,
} from "./editor-runtime.ts";

export class EditorProcess {
	private child: UtilityProcess | null = null;
	private database: PrivatePostgres | null = null;
	private stopping = false;
	origin: string | null = null;
	onFailure: (message: string) => void = () => {};

	async start(roots: string[]): Promise<string> {
		if (this.origin) return this.origin;
		if (this.database || this.child) throw new Error("Host is already starting or stopping.");
		this.stopping = false;
		const resources = app.isPackaged ? process.resourcesPath : resolve(app.getAppPath(), "../../dist");
		const paths = editorRuntimePaths(resources, process.env);
		await checkEditorRuntime(paths);
		const mediaRoots = await approvedMediaRoots(roots);
		const dataDir = process.env.KINEMA_DESKTOP_DATA_DIR || join(app.getPath("userData"), "editor");
		this.database = new PrivatePostgres(paths, dataDir);
		try {
			const databaseUrl = await this.database.start();
			const portPath = join(dataDir, "http-port");
			let port: number;
			try {
				port = Number(await readFile(portPath, "utf8"));
				if (!Number.isInteger(port) || port < 1024 || port > 65535)
					throw new Error("Invalid saved host port.");
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				port = await freeLoopbackPort();
				await writeFileAtomically(portPath, String(port));
			}
			const origin = `http://127.0.0.1:${port}`;
			const instanceId = randomUUID();
			const env: Record<string, string> = {};
			for (const [key, value] of Object.entries(process.env))
				if (value !== undefined && key !== "ELECTRON_RUN_AS_NODE") env[key] = value;
			Object.assign(env, {
				DATABASE_URL: databaseUrl,
				KINEMA_DATA_DIR: dataDir,
				KINEMA_MEDIA_ROOTS: JSON.stringify(mediaRoots),
				KINEMA_ASSETS_DIR: paths.client,
				KINEMA_BIND: "127.0.0.1",
				KINEMA_PORT: String(port),
				KINEMA_ORIGIN: origin,
				KINEMA_HOST_INSTANCE_ID: instanceId,
				KINEMA_FFMPEG: paths.ffmpeg,
				KINEMA_FFPROBE: paths.ffprobe,
			});
			const child = utilityProcess.fork(paths.entry, [], {
				serviceName: "Kinema Editor Host",
				stdio: "pipe",
				env,
			});
			this.child = child;
			// Host diagnostics stay in owner-only storage, never renderer-facing errors.
			const logPath = join(dataDir, "host.log");
			const output = createWriteStream(logPath, { flags: "a", mode: 0o600 });
			output.on("open", () => {
				void chmod(logPath, 0o600).catch(() => undefined);
			});
			output.on("error", () => {
				child.stdout?.resume();
				child.stderr?.resume();
			});
			child.stdout?.pipe(output, { end: false });
			child.stderr?.pipe(output, { end: false });
			child.once("exit", () => output.end());
			child.once("exit", () => {
				const wasReady = this.origin !== null;
				if (this.child === child) this.child = null;
				this.origin = null;
				if (!this.stopping && wasReady)
					this.onFailure(
						"The host stopped. Reopen Host on this Mac to recover; saved projects remain on disk.",
					);
			});
			for (let attempt = 0; attempt < 120; attempt++) {
				if (this.child !== child)
					throw new Error(
						"Host exited during startup. Check host.log in the host data directory and the database migrations.",
					);
				try {
					const response = await fetch(`${origin}/health`, {
						redirect: "error",
						signal: AbortSignal.timeout(1000),
					});
					if (response.ok && this.child === child) {
						const health = (await response.json()) as { instanceId?: string };
						if (health.instanceId === instanceId) {
							this.origin = origin;
							return origin;
						}
					}
				} catch {
					/* The host may still be migrating. */
				}
				await new Promise((resolve) => setTimeout(resolve, 500));
			}
			throw new Error("Host did not become healthy. Retry after checking the installed host build.");
		} catch (error) {
			await this.stop();
			throw error;
		}
	}

	async stop(): Promise<void> {
		this.stopping = true;
		const child = this.child;
		if (child)
			await new Promise<void>((resolve, reject) => {
				const timeout = setTimeout(() => child.kill(), 15_000);
				const deadline = setTimeout(
					() =>
						reject(new Error("Host did not stop; the database remains running to protect active writes.")),
					25_000,
				);
				child.once("exit", () => {
					clearTimeout(timeout);
					clearTimeout(deadline);
					resolve();
				});
				// The headless entry must accept this same request as SIGTERM.
				child.postMessage({ type: "shutdown" });
			});
		this.child = null;
		this.origin = null;
		await this.database?.stop();
		this.database = null;
	}
}
