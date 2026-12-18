import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
	access,
	chmod,
	lstat,
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import pg, { type Client } from "pg";

const run = promisify(execFile);
export type PostgresPaths = { postgres: string; initdb: string; pgCtl: string };

export async function standalonePostgresPaths(
	env: Record<string, string | undefined> = process.env,
): Promise<PostgresPaths> {
	const tool = async (name: string, key: string) => {
		const explicit = env[key];
		const candidates = explicit
			? [explicit]
			: [
					resolve("dist/tools/postgres/bin", name),
					resolve(".hoplite/native/bin", name),
					...(env.PATH ?? "")
						.split(":")
						.filter(Boolean)
						.map((dir) => resolve(dir, name)),
				];
		for (const path of candidates) {
			if (!isAbsolute(path)) throw new Error(`${key} must be an absolute executable path.`);
			try {
				await access(path, constants.X_OK);
				return path;
			} catch {
				/* Try the next installed runtime. */
			}
		}
		throw new Error(
			`Missing PostgreSQL tool ${name}. Install PostgreSQL or configure ${key}; no database setup is needed.`,
		);
	};
	return {
		postgres: await tool("postgres", "KINEMA_POSTGRES"),
		initdb: await tool("initdb", "KINEMA_INITDB"),
		pgCtl: await tool("pg_ctl", "KINEMA_PG_CTL"),
	};
}

/** Private Unix socket only; the session lock prevents competing hosts from owning shutdown. */
export class PrivatePostgres {
	private owner: Client | undefined;
	private starting = false;
	constructor(
		private readonly paths: PostgresPaths,
		private readonly root: string,
	) {}

	async start(): Promise<string> {
		if (this.owner || this.starting)
			throw new Error("Private PostgreSQL is already starting or owned by this host.");
		this.starting = true;
		try {
			return await this.open();
		} finally {
			this.starting = false;
		}
	}

	private async open(): Promise<string> {
		if (!isAbsolute(this.root)) throw new Error("Host data directory must be absolute.");
		await mkdir(this.root, { recursive: true, mode: 0o700 });
		await chmod(this.root, 0o700);
		const root = await realpath(this.root);
		const data = join(root, "postgres");
		let socket = join(root, "pg-socket");
		if (Buffer.byteLength(join(socket, ".s.PGSQL.5432")) > 100)
			socket = join(
				tmpdir(),
				`kinema-pg-${process.getuid?.() ?? "user"}-${createHash("sha256").update(root).digest("hex").slice(0, 20)}`,
			);
		if (Buffer.byteLength(join(socket, ".s.PGSQL.5432")) > 100)
			socket = join(
				"/tmp",
				`kinema-pg-${process.getuid?.() ?? "user"}-${createHash("sha256").update(root).digest("hex").slice(0, 20)}`,
			);
		await mkdir(socket, { recursive: true, mode: 0o700 });
		const socketInfo = await lstat(socket);
		if (!socketInfo.isDirectory() || (process.getuid && socketInfo.uid !== process.getuid()))
			throw new Error(
				"Private PostgreSQL socket directory must be owned by the current user and cannot be a symlink.",
			);
		await chmod(socket, 0o700);
		try {
			await access(join(data, "PG_VERSION"));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			// Publish only a complete cluster. Interrupted initdb never damages the persistent cluster.
			const staging = await mkdtemp(join(root, ".postgres-init-"));
			try {
				await run(
					this.paths.initdb,
					[
						"-D",
						staging,
						"-U",
						"kinema",
						"--auth-local=trust",
						"--auth-host=reject",
						"--encoding=UTF8",
						"--locale=C",
					],
					{ timeout: 120_000 },
				);
				await this.configure(staging, socket);
				try {
					await rename(staging, data);
				} catch (renameError) {
					if (!["EEXIST", "ENOTEMPTY"].includes((renameError as NodeJS.ErrnoException).code ?? ""))
						throw renameError;
					await access(join(data, "PG_VERSION"));
				}
			} finally {
				await rm(staging, { recursive: true, force: true });
			}
		}
		const version = (await readFile(join(data, "PG_VERSION"), "utf8")).trim();
		const binary = await run(this.paths.postgres, ["--version"], { timeout: 10_000 });
		if (!binary.stdout.includes(` ${version}.`))
			throw new Error(`PostgreSQL ${version} data needs the same major runtime. Back up before upgrading.`);
		// Existing clusters were configured by this manager; never rewrite a live cluster.
		try {
			await run(this.paths.pgCtl, ["-D", data, "status"], { timeout: 10_000 });
		} catch {
			try {
				await run(
					this.paths.pgCtl,
					["-D", data, "-l", join(root, "postgres.log"), "-w", "-t", "60", "start"],
					{ timeout: 70_000 },
				);
			} catch {
				// A concurrent starter or an interrupted previous host may already have started it.
				await run(this.paths.pgCtl, ["-D", data, "status"], { timeout: 10_000 });
			}
		}
		const databaseUrl = `postgresql://kinema@localhost/postgres?host=${encodeURIComponent(socket)}&port=5432`;
		let owner: Client | undefined;
		for (let attempt = 0; attempt < 240; attempt++) {
			const candidate = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 1000 });
			candidate.on("error", () => {
				if (this.owner === candidate) this.owner = undefined;
			});
			try {
				await candidate.connect();
				owner = candidate;
				break;
			} catch (error) {
				await candidate.end();
				if (
					!["57P03", "ENOENT", "ECONNREFUSED"].includes((error as NodeJS.ErrnoException).code ?? "") ||
					attempt === 239
				)
					throw error;
				await new Promise((resolve) => setTimeout(resolve, 250));
			}
		}
		if (!owner) throw new Error("Private PostgreSQL did not become ready; check postgres.log.");
		try {
			const lock = await owner.query("SELECT pg_try_advisory_lock(1263095365, 1346847813) AS owned");
			if (!lock.rows[0].owned)
				throw new Error(
					"Private PostgreSQL is already owned by another Kinema host using this data directory.",
				);
			this.owner = owner;
			return databaseUrl;
		} catch (error) {
			await owner.end();
			throw error;
		}
	}

	private async configure(data: string, socket: string) {
		const quote = (value: string) => `'${value.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`;
		await writeFile(
			join(data, "kinema.conf"),
			`listen_addresses = ''\nunix_socket_directories = ${quote(socket)}\nunix_socket_permissions = 0700\nport = 5432\n`,
			{ mode: 0o600 },
		);
		const config = await readFile(join(data, "postgresql.conf"), "utf8");
		await writeFile(join(data, "postgresql.conf"), `${config}\ninclude = 'kinema.conf'\n`, { mode: 0o600 });
	}

	async stop(): Promise<void> {
		if (!this.owner) return;
		const owner = this.owner;
		try {
			await owner.query("SELECT 1");
		} catch {
			if (this.owner === owner) this.owner = undefined;
			await owner.end();
			return;
		}
		if (this.owner !== owner) return;
		// Retain ownership until PostgreSQL has stopped, so a second host cannot adopt it mid-shutdown.
		await run(this.paths.pgCtl, ["-D", join(this.root, "postgres"), "-m", "fast", "-w", "-t", "60", "stop"], {
			timeout: 70_000,
		});
		this.owner = undefined;
		await owner.end();
	}
}
