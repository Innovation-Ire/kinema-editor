import { spawnSync } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

const native: string[] = [];
const unit: string[] = [];
for (const directory of ["apps/host/src", "shared/editor"]) {
	for (const file of await readdir(directory, { recursive: true })) {
		if (!file.endsWith(".test.ts")) continue;
		const path = join(directory, file);
		const source = await readFile(path, "utf8");
		(source.includes('from "node:test"') ? native : unit).push(path);
	}
}
for (const [command, args] of [
	[process.execPath, ["--experimental-transform-types", "--test", "--test-concurrency=1", ...native]],
	["bun", ["test", ...unit]],
] as const) {
	const result = spawnSync(command, args, { stdio: "inherit", env: process.env });
	if (result.error) throw result.error;
	if (result.status !== 0) process.exit(result.status ?? 1);
}
