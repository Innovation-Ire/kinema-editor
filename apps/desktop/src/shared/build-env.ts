// The environment a desktop build reads its settings from: apps/desktop/.env
// (git-ignored; see .env.example) under the process environment, which wins.
// Used by the vite.*.config.ts files at build time only.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function buildEnv(): Record<string, string | undefined> {
	const file = fileURLToPath(new URL("../../.env", import.meta.url));
	const fromFile: Record<string, string> = {};
	if (existsSync(file)) {
		for (const line of readFileSync(file, "utf8").split("\n")) {
			const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
			if (match?.[1]) fromFile[match[1]] = (match[2] ?? "").replace(/^(["'])(.*)\1$/, "$2");
		}
	}
	return { ...fromFile, ...process.env };
}
