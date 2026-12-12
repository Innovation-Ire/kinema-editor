// Builds the standalone `kinema` binary (`pnpm cli:build`) and installs it
// (`pnpm cli:install`, which builds first) to ~/.local/bin/kinema.
//
// `bun build --compile` bundles apps/cli/kinema.ts and everything it imports
// (#shared/*, zod) into one executable with the Bun runtime inside, so it runs
// from any directory without the repo. The binary does not read .env or
// bunfig.toml from the directory it runs in: an agent running `kinema` inside
// some other project must not pick up that project's settings.
//
// Usage: bun apps/cli/build.ts [--install] [--target bun-darwin-arm64]

import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
	args: Bun.argv.slice(2),
	options: { install: { type: "boolean" }, target: { type: "string" } },
});
const root = resolve(import.meta.dir, "../..");
const outfile = join(root, "dist", "cli", "kinema");

/** KINEMA_API_SERVER, else API_ORIGIN from the deployment's wrangler.deploy.jsonc, else "" (built-in default). */
function apiServer(): string {
	const fromEnv = process.env.KINEMA_API_SERVER?.trim();
	if (fromEnv) return fromEnv.replace(/\/+$/, "");
	const file = join(root, "wrangler.deploy.jsonc");
	if (!existsSync(file)) return "";
	return /"API_ORIGIN"\s*:\s*"([^"]+)"/.exec(readFileSync(file, "utf8"))?.[1]?.replace(/\/+$/, "") ?? "";
}
const target = values.target ?? "bun-darwin-arm64";

function say(line: string): void {
	process.stdout.write(`${line}\n`);
}

async function git(args: string[]): Promise<string> {
	const proc = Bun.spawn(["git", ...args], { cwd: root, stdout: "pipe", stderr: "ignore" });
	const [text, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
	return code === 0 ? text.trim() : "";
}

const build = {
	commit: (await git(["rev-parse", "--short", "HEAD"])) || "unknown",
	// Uncommitted changes to anything compiled in.
	dirty: (await git(["status", "--porcelain", "--", "apps/cli", "shared", "package.json"])) !== "",
	builtAt: new Date().toISOString(),
	target,
};

mkdirSync(join(root, "dist", "cli"), { recursive: true });
const proc = Bun.spawn(
	[
		process.execPath,
		"build",
		join(root, "apps/cli", "kinema.ts"),
		"--compile",
		`--target=${target}`,
		"--minify",
		// Precompiled bytecode skips parsing the bundle on every run: about
		// 11 ms off each command (bench: cli.warm.*, cli.cmd.*). Bun only emits
		// bytecode for CommonJS, so the entry has no top-level await.
		"--bytecode",
		"--format=cjs",
		"--sourcemap=inline",
		"--no-compile-autoload-dotenv",
		"--no-compile-autoload-bunfig",
		"--define",
		`KINEMA_BUILD=${JSON.stringify(build)}`,
		// The default API host for API keys (apps/cli/lib/api.ts API_SERVER); empty keeps the built-in one.
		"--define",
		`KINEMA_API_SERVER=${JSON.stringify(apiServer())}`,
		"--outfile",
		outfile,
	],
	{ cwd: root, stdout: "inherit", stderr: "inherit" },
);
const code = await proc.exited;
if (code !== 0) {
	process.stderr.write(`bun build failed (exit ${code})\n`);
	process.exit(code);
}
say(
	`built ${outfile} (${(statSync(outfile).size / 1e6).toFixed(0)} MB, ${build.commit}${build.dirty ? "-dirty" : ""}, ${target})`,
);

if (values.install) {
	const binDir = join(homedir(), ".local", "bin");
	const installed = join(binDir, "kinema");
	mkdirSync(binDir, { recursive: true });
	copyFileSync(outfile, installed);
	chmodSync(installed, 0o755);
	say(`installed ${installed}`);
	const onPath = (process.env.PATH ?? "").split(delimiter).some((dir) => resolve(dir) === binDir);
	if (!onPath) {
		say(`\n${binDir} is not on your PATH. Add it, e.g. for zsh:`);
		say(`  echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc && exec zsh`);
	}
}
