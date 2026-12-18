import { spawn } from "node:child_process";
import { access } from "node:fs/promises";
import { resolve } from "node:path";
import { repositoryRoot } from "./generate-routes.ts";

const mode = process.argv[2] ?? "start";
if (!["start", "dev", "setup"].includes(mode)) throw new Error("Usage: local.ts [start|dev|setup]");
process.chdir(repositoryRoot);

async function run(entry: string) {
	const child = spawn(process.execPath, [entry], { stdio: "inherit", env: process.env });
	const interrupt = () => child.kill("SIGINT");
	const terminate = () => child.kill("SIGTERM");
	process.once("SIGINT", interrupt);
	process.once("SIGTERM", terminate);
	try {
		await new Promise<void>((done, reject) => {
			child.once("error", reject);
			child.once("exit", (code, signal) => {
				if (code === 0) done();
				else reject(new Error(`${entry} exited with ${code ?? signal}`));
			});
		});
	} finally {
		process.removeListener("SIGINT", interrupt);
		process.removeListener("SIGTERM", terminate);
	}
}

if (mode !== "start") await run("scripts/editor/build.ts");
if (mode === "setup") {
	process.stdout.write(
		"Local build ready. Run pnpm start to initialize the private database and start Kinema.\n",
	);
} else {
	try {
		await access(resolve("dist/host/main.mjs"));
		await access(resolve("dist/editor-client/index.html"));
	} catch {
		throw new Error("Run pnpm build first, or pnpm dev to build and start locally.");
	}
	await run("dist/host/main.mjs");
}
