import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { createServer } from "node:net";
import { isAbsolute, join } from "node:path";

export type EditorRuntimePaths = {
	postgres: string;
	initdb: string;
	pgCtl: string;
	ffmpeg: string;
	ffprobe: string;
	entry: string;
	client: string;
};

export function editorRuntimePaths(resources: string, env: NodeJS.ProcessEnv): EditorRuntimePaths {
	const tool = (name: string, override: string, group: string) => {
		const path = env[override] || join(resources, "tools", group, "bin", name);
		if (!isAbsolute(path)) throw new Error(`${override} must be an absolute executable path.`);
		return path;
	};
	return {
		postgres: tool("postgres", "KINEMA_POSTGRES", "postgres"),
		initdb: tool("initdb", "KINEMA_INITDB", "postgres"),
		pgCtl: tool("pg_ctl", "KINEMA_PG_CTL", "postgres"),
		ffmpeg: tool("ffmpeg", "KINEMA_FFMPEG", "ffmpeg"),
		ffprobe: tool("ffprobe", "KINEMA_FFPROBE", "ffmpeg"),
		entry: join(resources, "host", "main.mjs"),
		client: join(resources, "editor-client"),
	};
}

export async function checkEditorRuntime(paths: EditorRuntimePaths): Promise<void> {
	for (const [name, path] of Object.entries(paths)) {
		try {
			await access(path, name === "entry" || name === "client" ? constants.R_OK : constants.X_OK);
		} catch {
			throw new Error(
				`Missing ${name}: ${path}. Install a complete Kinema host build or configure the explicit tool path. No system-tool fallback is used.`,
			);
		}
	}
	await access(join(paths.client, "index.html"), constants.R_OK);
}

export async function approvedMediaRoots(roots: unknown): Promise<string[]> {
	if (!Array.isArray(roots) || roots.some((root) => typeof root !== "string" || !isAbsolute(root)))
		throw new Error("Media roots must be absolute directories selected by the owner.");
	return [
		...new Set(
			await Promise.all(
				roots.map(async (root: string) => {
					const canonical = await realpath(root);
					if (!(await stat(canonical)).isDirectory() || canonical === "/")
						throw new Error("Select a media directory, not the filesystem root.");
					return canonical;
				}),
			),
		),
	];
}

export async function freeLoopbackPort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No local port available.");
	await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
	return address.port;
}
