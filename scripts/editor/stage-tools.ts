import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
	access,
	cp,
	lstat,
	mkdir,
	readdir,
	readFile,
	realpath,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { repositoryRoot } from "./generate-routes.ts";

const source = process.env.KINEMA_TOOLS_SOURCE;
const platform = process.argv[2];
const arch = process.argv[3];
if (
	!source ||
	!isAbsolute(source) ||
	!["darwin", "linux"].includes(platform ?? "") ||
	!["arm64", "x64"].includes(arch ?? "")
)
	throw new Error(
		"Set absolute KINEMA_TOOLS_SOURCE; usage: stage-tools.ts <darwin|linux> <arm64|x64>. Supply complete relocatable postgres/ and ffmpeg/ trees.",
	);
const root = await realpath(source);
const within = (path: string) => {
	const rel = relative(root, path);
	return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
};
const hashes: Record<string, string> = {};
async function inspect(directory: string): Promise<void> {
	for (const item of await readdir(directory, { withFileTypes: true })) {
		const path = join(directory, item.name);
		const resolved = await realpath(path);
		if (!within(resolved)) throw new Error(`Runtime symlink escapes supplied tree: ${relative(root, path)}`);
		if (item.isSymbolicLink()) {
			const { readlink } = await import("node:fs/promises");
			if (isAbsolute(await readlink(path)))
				throw new Error(`Absolute runtime symlink is not relocatable: ${relative(root, path)}`);
		} else if (item.isDirectory()) await inspect(path);
		else if (item.isFile())
			hashes[relative(root, path)] = createHash("sha256")
				.update(await readFile(path))
				.digest("hex");
		else throw new Error(`Unsupported runtime file: ${relative(root, path)}`);
	}
}
for (const group of ["postgres", "ffmpeg"]) {
	if (!(await lstat(join(root, group))).isDirectory()) throw new Error(`${group} must be a real directory.`);
	await inspect(join(root, group));
}
for (const binary of [
	"postgres/bin/postgres",
	"postgres/bin/initdb",
	"postgres/bin/pg_ctl",
	"postgres/bin/psql",
	"postgres/bin/pg_dump",
	"postgres/bin/pg_restore",
	"ffmpeg/bin/ffmpeg",
	"ffmpeg/bin/ffprobe",
]) {
	const path = join(root, binary);
	await access(path, constants.X_OK);
	const bytes = await readFile(path);
	if (platform === "linux") {
		const machine = arch === "arm64" ? 183 : 62;
		if (
			bytes.length < 20 ||
			bytes.subarray(0, 4).toString("hex") !== "7f454c46" ||
			bytes[4] !== 2 ||
			bytes[5] !== 1 ||
			bytes.readUInt16LE(18) !== machine
		)
			throw new Error(`${binary} must be a real Linux ${arch} ELF executable, not a wrapper.`);
	} else {
		const cpu = arch === "arm64" ? 0x0100000c : 0x01000007;
		if (bytes.length < 8 || bytes.readUInt32LE(0) !== 0xfeedfacf || bytes.readUInt32LE(4) !== cpu)
			throw new Error(
				`${binary} must be a real thin Mach-O ${arch} executable; stage one architecture at a time.`,
			);
	}
}
await access(join(root, "postgres/share/postgres.bki"));
await access(join(root, "postgres/lib"));
const destination = resolve(repositoryRoot, "dist/tools");
try {
	await access(destination);
	throw new Error("dist/tools already exists; move it aside explicitly before staging another runtime.");
} catch (error) {
	if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
}
const temporary = `${destination}.${randomUUID()}.tmp`;
await mkdir(temporary, { recursive: true });
try {
	for (const group of ["postgres", "ffmpeg"])
		await cp(join(root, group), join(temporary, group), { recursive: true, verbatimSymlinks: true });
	await writeFile(
		join(temporary, "manifest.json"),
		JSON.stringify({ platform, arch, files: hashes }, null, 2),
	);
	await rename(temporary, destination);
} finally {
	await rm(temporary, { recursive: true, force: true });
}
process.stdout.write(
	`Staged ${platform}/${arch} runtime. Verify relocation, linked libraries, versions, encoders and licenses on the target OS before release.\n`,
);
