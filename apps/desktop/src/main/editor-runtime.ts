import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, chmod, mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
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

/** Private Unix socket only: no TCP listener, password or database port exposed. */
export class PrivatePostgres {
	private started = false;
	constructor(
		private readonly paths: EditorRuntimePaths,
		private readonly root: string,
	) {}
	async start(): Promise<string> {
		if (!isAbsolute(this.root)) throw new Error("Host data directory must be absolute.");
		const data = join(this.root, "postgres");
		const socket = join(this.root, "pg-socket");
		// PostgreSQL Unix socket paths have a platform-dependent ~104 byte limit.
		if (Buffer.byteLength(join(socket, ".s.PGSQL.5432")) > 100)
			throw new Error(
				"Host data path is too long for PostgreSQL sockets. Configure a shorter KINEMA_DESKTOP_DATA_DIR.",
			);
		for (const directory of [this.root, socket]) {
			await mkdir(directory, { recursive: true, mode: 0o700 });
			await chmod(directory, 0o700);
		}
		let initialized = false;
		try {
			await access(join(data, "PG_VERSION"));
			initialized = true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		if (!initialized)
			await run(
				this.paths.initdb,
				[
					"-D",
					data,
					"-U",
					"kinema",
					"--auth-local=trust",
					"--auth-host=reject",
					"--encoding=UTF8",
					"--locale=C",
				],
				{ timeout: 120_000 },
			);
		const version = (await readFile(join(data, "PG_VERSION"), "utf8")).trim();
		const binary = await run(this.paths.postgres, ["--version"], { timeout: 10_000 });
		if (!binary.stdout.includes(` ${version}.`))
			throw new Error(`PostgreSQL ${version} data needs the same major runtime. Back up before upgrading.`);
		// A config file avoids shell interpolation in pg_ctl's -o argument.
		const quote = (value: string) => `'${value.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`;
		await writeFile(
			join(data, "kinema.conf"),
			`listen_addresses = ''\nunix_socket_directories = ${quote(socket)}\nunix_socket_permissions = 0700\nport = 5432\n`,
			{ mode: 0o600 },
		);
		const config = await readFile(join(data, "postgresql.conf"), "utf8");
		if (!config.includes("include = 'kinema.conf'"))
			await writeFile(join(data, "postgresql.conf"), `${config}\ninclude = 'kinema.conf'\n`, { mode: 0o600 });
		try {
			await run(
				this.paths.pgCtl,
				["-D", data, "-l", join(this.root, "postgres.log"), "-w", "-t", "60", "start"],
				{ timeout: 70_000 },
			);
			this.started = true;
		} catch {
			// A timed-out start may still have launched PostgreSQL. Keep it stoppable.
			try {
				await run(this.paths.pgCtl, ["-D", data, "status"], { timeout: 10_000 });
				this.started = true;
			} catch {
				/* No owned postmaster is running. */
			}
			throw new Error(
				"Private PostgreSQL could not start. Check postgres.log in the host data directory. If an earlier app crash left it running, Stop hosting and retry.",
			);
		}
		return `postgresql://kinema@localhost/postgres?host=${encodeURIComponent(socket)}&port=5432`;
	}
	async stop(): Promise<void> {
		if (!this.started) return;
		await run(this.paths.pgCtl, ["-D", join(this.root, "postgres"), "-m", "fast", "-w", "-t", "60", "stop"], {
			timeout: 70_000,
		});
		this.started = false;
	}
}
