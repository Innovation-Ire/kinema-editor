import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cp,
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	readlink,
	realpath,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const source = {
	version: "15.18",
	url: "https://ftp.postgresql.org/pub/source/v15.18/postgresql-15.18.tar.bz2",
	sha256: "11df0df97fe3ea4ba9a791faaf39cee1d2fe571e78885b5b55d8517d27c323b4",
};
export const acknowledgement = "approved-postgresql-15.18-build-relocate-sign-smoke";
const repository = fileURLToPath(new URL("../../", import.meta.url));
export type Command = { tool: string; args: string[] };
export type Input = {
	archive: string;
	work: string;
	arch: "arm64" | "x64";
	deploymentTarget: string;
	electronVersion: string;
	electronMinimum: string;
};

function version(value: string): number[] {
	if (!/^\d+\.\d+(?:\.\d+)?$/.test(value)) throw new Error(`Invalid version: ${value}`);
	return value.split(".").map(Number);
}
function atLeast(value: string, minimum: string): boolean {
	const a = version(value);
	const b = version(minimum);
	for (let i = 0; i < 3; i++) {
		if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
	}
	return true;
}

// Supply the local pinned Electron app's XML Info.plist; no guessed OS support floor.
export function electronEvidence(xml: string, expectedVersion: string) {
	const field = (key: string) => xml.match(new RegExp(`<key>${key}</key>\\s*<string>([^<]+)</string>`))?.[1];
	const electronVersion = field("CFBundleShortVersionString");
	const electronMinimum = field("LSMinimumSystemVersion");
	if (electronVersion !== expectedVersion || !electronMinimum)
		throw new Error(
			"Supply XML Info.plist from the repository-pinned Electron app with LSMinimumSystemVersion.",
		);
	version(electronMinimum);
	return { electronVersion, electronMinimum };
}

export function buildPlan(input: Input) {
	if (!["arm64", "x64"].includes(input.arch)) throw new Error("Only thin darwin arm64/x64 are supported.");
	for (const path of [input.archive, input.work]) {
		if (!isAbsolute(path) || /[\r\n\0]/.test(path))
			throw new Error("Archive and work paths must be absolute.");
	}
	// PostgreSQL's makefiles do not support whitespace in the build prefix.
	if (/\s/.test(input.work))
		throw new Error("Build work path must not contain whitespace; relocated path will.");
	if (!atLeast(input.deploymentTarget, input.electronMinimum))
		throw new Error("Deployment target is below the supplied Electron minimum.");
	const prefix = join(input.work, "install");
	const configure: Command = {
		tool: join(input.work, "source/postgresql-15.18/configure"),
		args: [
			`--prefix=${prefix}`,
			`--libdir=${prefix}/lib`,
			`--datadir=${prefix}/share`,
			"--disable-rpath",
			"--without-readline",
			"--without-zlib",
			"--without-icu",
			"--without-openssl",
			"--without-ldap",
			"--without-gssapi",
			"--without-lz4",
			"--without-zstd",
			"--without-pam",
			"--without-bonjour",
			"--without-libxml",
			"--without-libxslt",
			"--without-perl",
			"--without-python",
			"--without-tcl",
			"--without-llvm",
			"--with-unix-socket-directories=",
			"--with-system-tzdata=/usr/share/zoneinfo",
		],
	};
	return {
		source,
		input,
		platform: "darwin",
		prefix,
		output: join(input.work, "relocated runtime/postgres"),
		configure,
		commands: [
			configure,
			{ tool: "/usr/bin/make", args: ["-j2"] },
			{ tool: "/usr/bin/make", args: ["install"] },
		],
		gate: "--execute and KINEMA_POSTGRES_BUILD_APPROVAL acknowledgement required; no downloads",
	};
}

export function assertExecution(input: Input, platform: string, arch: string, approval?: string) {
	if (approval !== acknowledgement)
		throw new Error("Native build/relocation/signing/smoke approval acknowledgement missing.");
	if (platform !== "darwin" || arch !== input.arch)
		throw new Error("Execution requires native macOS of the requested architecture.");
}

export function validateArchiveEntries(names: string[], verbose: string[]) {
	if (!names.length || !names.includes("postgresql-15.18/configure"))
		throw new Error("Missing official source root/configure.");
	for (const name of names) {
		if (
			!/^postgresql-15\.18(?:\/|$)/.test(name) ||
			name.split("/").some((part) => part === "..") ||
			/[\r\n\0]/.test(name)
		)
			throw new Error(`Unsafe archive member: ${name}`);
	}
	if (verbose.length !== names.length || verbose.some((entry) => !/^[d-]/.test(entry)))
		throw new Error("Archive links and special files are not accepted.");
}

export function parseLinks(output: string): string[] {
	return output
		.split("\n")
		.slice(1)
		.filter((line) => line.trim())
		.map((line) => {
			const match = line.match(/^\s+(.+) \(compatibility version /);
			if (!match?.[1]) throw new Error(`Unrecognized otool dependency: ${line}`);
			return match[1];
		});
}
export function parseRpaths(output: string): string[] {
	return [...output.matchAll(/cmd LC_RPATH\s+cmdsize \d+\s+path (.+) \(offset \d+\)/g)].map(
		(match) => match[1] ?? "",
	);
}
function inside(root: string, path: string) {
	const rel = relative(root, path);
	return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}
const systemLink = (link: string) =>
	/^(\/usr\/lib\/|\/System\/Library\/)/.test(link) && !link.split("/").includes("..");
export function relocatedLink(
	file: string,
	link: string,
	prefix: string,
	root: string,
	files: string[],
): string {
	if (systemLink(link)) return link;
	let target: string;
	if (prefix && link.startsWith(`${prefix}/`)) target = join(root, relative(prefix, link));
	else if (link.startsWith("@loader_path/")) target = resolve(file, "..", link.slice(13));
	else throw new Error(`External or unresolved dependency: ${link}`);
	if (!inside(root, target) || !files.includes(target))
		throw new Error(`Missing/escaping dependency: ${link}`);
	return `@loader_path/${relative(resolve(file, ".."), target)}`;
}
export function auditRpaths(file: string, rpaths: string[], root: string) {
	for (const path of rpaths) {
		if (!path.startsWith("@loader_path/") || !inside(root, resolve(file, "..", path.slice(13))))
			throw new Error(`External or unresolved rpath: ${path}`);
	}
}

export function smokePlan(root: string, temporary: string): Command[] {
	if (!/^\/tmp\/[A-Za-z0-9._-]+$/.test(temporary))
		throw new Error("Smoke directory must be a short private /tmp path.");
	const data = join(temporary, "data");
	const connection = ["-h", temporary, "-U", "kinema", "-d", "postgres"];
	const command = (tool: string, args: string[]): Command => ({ tool: join(root, "bin", tool), args });
	return [
		command("initdb", [
			"-D",
			data,
			"-U",
			"kinema",
			"--auth-local=trust",
			"--auth-host=reject",
			"--no-locale",
			"--encoding=UTF8",
		]),
		command("pg_ctl", [
			"-D",
			data,
			"-l",
			join(temporary, "server.log"),
			"-w",
			"-t",
			"30",
			"-o",
			`-c listen_addresses='' -c unix_socket_directories=${temporary} -c unix_socket_permissions=0700`,
			"start",
		]),
		command("psql", [
			...connection,
			"-X",
			"-v",
			"ON_ERROR_STOP=1",
			"-c",
			"CREATE TABLE runtime_smoke (value text); INSERT INTO runtime_smoke VALUES ('relocated');",
		]),
		command("pg_dump", [
			...connection,
			"--format=custom",
			"--compress=0",
			"--file",
			join(temporary, "backup.dump"),
		]),
		command("psql", [...connection, "-X", "-v", "ON_ERROR_STOP=1", "-c", "DROP TABLE runtime_smoke;"]),
		command("pg_restore", [...connection, "--exit-on-error", join(temporary, "backup.dump")]),
		command("psql", [
			...connection,
			"-X",
			"-v",
			"ON_ERROR_STOP=1",
			"-At",
			"-c",
			"SELECT value FROM runtime_smoke;",
		]),
		command("pg_ctl", ["-D", data, "-w", "-t", "30", "-m", "fast", "stop"]),
	];
}

async function tree(root: string): Promise<string[]> {
	const files: string[] = [];
	for (const entry of await readdir(root, { withFileTypes: true })) {
		const path = join(root, entry.name);
		if (entry.isDirectory()) files.push(...(await tree(path)));
		else if (entry.isFile()) files.push(path);
		else if (!entry.isSymbolicLink()) throw new Error(`Unsupported installed file: ${path}`);
	}
	return files;
}
async function checkSymlinks(root: string, directory = root): Promise<void> {
	for (const entry of await readdir(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isSymbolicLink()) {
			if (isAbsolute(await readlink(path)) || !inside(root, await realpath(path)))
				throw new Error(`Nonrelocatable symlink: ${path}`);
		} else if (entry.isDirectory()) await checkSymlinks(root, path);
	}
}
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
export function verifyArchiveDigest(bytes: Buffer) {
	if (digest(bytes) !== source.sha256)
		throw new Error("PostgreSQL source SHA256 mismatch; nothing extracted/executed.");
}
export function auditDeploymentTarget(loadCommands: string, target: string) {
	const minimum =
		loadCommands.match(/cmd LC_BUILD_VERSION\s+cmdsize \d+\s+platform (?:1|macos)\s+minos ([\d.]+)/)?.[1] ??
		loadCommands.match(/cmd LC_VERSION_MIN_MACOSX\s+cmdsize \d+\s+version ([\d.]+)/)?.[1];
	if (!minimum || !atLeast(target, minimum))
		throw new Error("Mach-O deployment target missing or newer than requested.");
}

export async function execute(input: Input) {
	assertExecution(input, process.platform, process.arch, process.env.KINEMA_POSTGRES_BUILD_APPROVAL);
	const plan = buildPlan(input);
	const env: NodeJS.ProcessEnv = {
		PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
		HOME: input.work,
		TMPDIR: "/tmp",
		LANG: "C",
		LC_ALL: "C",
		MACOSX_DEPLOYMENT_TARGET: input.deploymentTarget,
		CC: "/usr/bin/clang",
		CXX: "/usr/bin/clang++",
		CFLAGS: `-O2 -arch ${input.arch === "x64" ? "x86_64" : "arm64"} -mmacosx-version-min=${input.deploymentTarget}`,
		LDFLAGS: "-Wl,-headerpad_max_install_names",
	};
	const run = (command: Command, cwd = input.work): string => {
		const result = spawnSync(command.tool, command.args, {
			cwd,
			env,
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
		});
		if (result.error || result.status !== 0)
			throw new Error(`${command.tool} failed: ${result.error?.message ?? result.stderr}`);
		return result.stdout.trimEnd();
	};
	if (!(await lstat(input.archive)).isFile()) throw new Error("Archive must be a regular local file.");
	await mkdir(input.work, { recursive: false }); // Never overwrite or reuse a prior build.
	const archive = join(input.work, "postgresql-15.18.tar.bz2");
	await cp(input.archive, archive, { errorOnExist: true, force: false });
	verifyArchiveDigest(await readFile(archive));
	const toolchain = Object.fromEntries([
		["clang", run({ tool: "/usr/bin/clang", args: ["--version"] })],
		["make", run({ tool: "/usr/bin/make", args: ["--version"] })],
		["sdk", run({ tool: "/usr/bin/xcrun", args: ["--show-sdk-version"] })],
		["macOS", run({ tool: "/usr/bin/sw_vers", args: [] })],
	]);
	// Reject Rosetta execution even when Node's architecture matches the requested output.
	const hardware = run({ tool: "/usr/sbin/sysctl", args: ["-in", "hw.optional.arm64"] });
	if ((hardware === "1") !== (input.arch === "arm64"))
		throw new Error("Native build required; Rosetta/cross compilation is not allowed.");
	const names = run({ tool: "/usr/bin/tar", args: ["-tjf", archive] }).split("\n");
	const entries = run({ tool: "/usr/bin/tar", args: ["-tvjf", archive] }).split("\n");
	validateArchiveEntries(names, entries);
	await mkdir(join(input.work, "source"));
	run({ tool: "/usr/bin/tar", args: ["-xjf", archive, "--no-same-owner", "-C", join(input.work, "source")] });
	await mkdir(join(input.work, "build"));
	for (const command of plan.commands) run(command, join(input.work, "build"));
	await mkdir(plan.output, { recursive: true });
	for (const directory of ["bin", "lib", "share"])
		await rename(join(plan.prefix, directory), join(plan.output, directory));
	await rename(plan.prefix, join(input.work, "unused-install"));
	await checkSymlinks(plan.output);
	const files = await tree(plan.output);
	const macho: string[] = [];
	for (const file of files) {
		const bytes = await readFile(file);
		if (bytes.length < 8 || bytes.readUInt32LE(0) !== 0xfeedfacf) continue;
		if (bytes.readUInt32LE(4) !== (input.arch === "arm64" ? 0x0100000c : 0x01000007))
			throw new Error(`Wrong Mach-O architecture: ${file}`);
		macho.push(file);
	}
	for (const binary of ["postgres", "initdb", "pg_ctl", "psql", "pg_dump", "pg_restore"])
		if (!macho.includes(join(plan.output, "bin", binary)))
			throw new Error(`Missing thin Mach-O executable: ${binary}`);
	await lstat(join(plan.output, "share/postgres.bki"));
	const allPaths = [...macho];
	for (const name of await readdir(plan.output, { recursive: true })) {
		const path = join(plan.output, name);
		if (
			(await lstat(path)).isSymbolicLink() &&
			(await Promise.all(macho.map((file) => realpath(file)))).includes(await realpath(path))
		)
			allPaths.push(path);
	}
	const audit: Record<string, { links: string[]; rpaths: string[] }> = {};
	for (const file of macho) {
		const links = parseLinks(run({ tool: "/usr/bin/otool", args: ["-L", file] }));
		const ids = run({ tool: "/usr/bin/otool", args: ["-D", file] })
			.split("\n")
			.slice(1)
			.filter(Boolean);
		for (const id of ids)
			run({
				tool: "/usr/bin/install_name_tool",
				args: ["-id", relocatedLink(file, id, plan.prefix, plan.output, allPaths), file],
			});
		for (const link of links.filter((link) => !ids.includes(link))) {
			const replacement = relocatedLink(file, link, plan.prefix, plan.output, allPaths);
			if (replacement !== link)
				run({ tool: "/usr/bin/install_name_tool", args: ["-change", link, replacement, file] });
		}
		const loadCommands = run({ tool: "/usr/bin/otool", args: ["-l", file] });
		auditDeploymentTarget(loadCommands, input.deploymentTarget);
		const rpaths = parseRpaths(loadCommands);
		for (const path of rpaths) {
			if (!path.startsWith(`${plan.prefix}/`)) auditRpaths(file, [path], plan.output);
		}
		// No rpath is needed after every bundled dependency uses @loader_path.
		for (const path of rpaths)
			run({ tool: "/usr/bin/install_name_tool", args: ["-delete_rpath", path, file] });
	}
	for (const file of macho) {
		const links = parseLinks(run({ tool: "/usr/bin/otool", args: ["-L", file] }));
		for (const link of links) relocatedLink(file, link, "", plan.output, allPaths);
		const rpaths = parseRpaths(run({ tool: "/usr/bin/otool", args: ["-l", file] }));
		auditRpaths(file, rpaths, plan.output);
		audit[relative(plan.output, file)] = { links, rpaths };
		run({ tool: "/usr/bin/codesign", args: ["--force", "--sign", "-", "--timestamp=none", file] });
		run({ tool: "/usr/bin/codesign", args: ["--verify", "--strict", file] });
	}
	await cp(join(input.work, "source/postgresql-15.18/COPYRIGHT"), join(plan.output, "COPYRIGHT"));
	const manifest = {
		...plan,
		toolchain,
		environment: env,
		audit,
		signing: "ad-hoc",
		smoke: "pending",
		files: {} as Record<string, string>,
	};
	for (const file of await tree(plan.output))
		manifest.files[relative(plan.output, file)] = digest(await readFile(file));
	const manifestPath = join(plan.output, "build-manifest.json");
	await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
	const temporary = await mkdtemp("/tmp/kinema-pg-");
	const commands = smokePlan(plan.output, temporary);
	const stop = commands.at(-1);
	if (!stop) throw new Error("Missing smoke shutdown command.");
	let stopped = false;
	const cleanup = async () => {
		if (!stopped) {
			try {
				await lstat(join(temporary, "data/postmaster.pid"));
				run(stop);
			} catch (error) {
				// Leave data/logs intact if shutdown failed rather than deleting a live cluster.
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}
		await rm(temporary, { recursive: true, force: true });
	};
	try {
		for (const [index, command] of commands.entries()) {
			const result = run(command);
			if (index === 6 && result !== "relocated") throw new Error("Relocated dump/restore result mismatch.");
		}
		stopped = true;
		manifest.smoke = "passed";
		await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
	} finally {
		await cleanup();
	}
	return plan.output;
}

async function main() {
	const args = process.argv.slice(2);
	const executeRequested = args.includes("--execute");
	const values: Record<string, string> = {};
	for (let i = 0; i < args.length; i++) {
		const key = args[i];
		if (key === "--execute") continue;
		const value = args[i + 1];
		if (
			!key ||
			!["--archive", "--work", "--arch", "--deployment-target", "--electron-info"].includes(key) ||
			!value ||
			value.startsWith("--") ||
			values[key]
		)
			throw new Error(
				"Usage: postgres-runtime.ts --archive /local/source.tar.bz2 --work /new/build --arch arm64|x64 --deployment-target VERSION [--electron-info /local/Electron.app/Contents/Info.plist] [--execute]",
			);
		values[key] = value;
		i++;
	}
	const required = (key: string): string => {
		const value = values[key];
		if (!value) throw new Error(`Missing required option: ${key}`);
		return value;
	};
	const desktop = JSON.parse(await readFile(join(repository, "apps/desktop/package.json"), "utf8"));
	const targets = JSON.parse(await readFile(join(repository, "apps/desktop/runtime-targets.json"), "utf8"));
	if (
		targets.platform !== "darwin" ||
		targets.electronVersion !== desktop.devDependencies.electron ||
		!targets.architectures.includes(values["--arch"])
	)
		throw new Error("Desktop runtime targets must match pinned Electron and requested architecture.");
	if (executeRequested && !values["--electron-info"])
		throw new Error("--execute requires --electron-info from the local pinned Electron app.");
	const evidence = values["--electron-info"]
		? electronEvidence(await readFile(values["--electron-info"], "utf8"), desktop.devDependencies.electron)
		: { electronVersion: targets.electronVersion, electronMinimum: targets.minimumDeploymentTarget };
	if (!atLeast(targets.minimumDeploymentTarget, evidence.electronMinimum))
		throw new Error("Supplied Electron minimum exceeds desktop runtime target; review shared configuration.");
	const deploymentTarget = required("--deployment-target");
	if (
		!atLeast(deploymentTarget, targets.minimumDeploymentTarget) ||
		!atLeast(targets.minimumDeploymentTarget, deploymentTarget)
	)
		throw new Error("Deployment target must equal the shared desktop minimumDeploymentTarget for packaging.");
	const input: Input = {
		archive: required("--archive"),
		work: required("--work"),
		arch: values["--arch"] as Input["arch"],
		deploymentTarget,
		...evidence,
	};
	const plan = buildPlan(input);
	process.stdout.write(`${JSON.stringify(executeRequested ? await execute(input) : plan, null, 2)}\n`);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
