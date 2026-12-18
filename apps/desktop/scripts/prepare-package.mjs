import { spawnSync } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
if (process.platform !== "darwin") throw new Error("Desktop package preparation must run on macOS.");
const source = process.env.KINEMA_TOOLS_SOURCE;
if (!source || !isAbsolute(source)) {
	throw new Error(
		"Mac release blocked: set KINEMA_TOOLS_SOURCE to an approved, pre-provisioned relocatable PostgreSQL + FFmpeg runtime tree. Homebrew FFmpeg alone is insufficient. No PostgreSQL download or packaging-gate bypass is authorized by this script.",
	);
}
for (const file of [
	"postgres/bin/postgres",
	"postgres/bin/initdb",
	"postgres/bin/pg_ctl",
	"postgres/bin/psql",
	"postgres/bin/pg_dump",
	"postgres/bin/pg_restore",
	"ffmpeg/bin/ffmpeg",
	"ffmpeg/bin/ffprobe",
]) {
	accessSync(resolve(source, file), constants.X_OK);
}
function run(args) {
	const result = spawnSync(process.execPath, args, { cwd: root, stdio: "inherit", env: process.env });
	if (result.error) throw result.error;
	if (result.status !== 0)
		throw new Error(`Package preparation failed: ${args.join(" ")} (exit ${result.status})`);
}
run(["scripts/editor/build.ts"]);
run(["scripts/editor/stage-tools.ts", "darwin", process.arch]);
