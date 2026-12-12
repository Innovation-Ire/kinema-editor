// Publish a local video to the cloud Kinema. The CLI's upload pipeline
// (apps/cli/lib/upload.ts) runs on Bun APIs (Bun.file, Bun.spawn), so it can't be
// imported into Electron's Node; the `kinema` binary is the robust path: it
// resumes interrupted uploads, makes the proxy, and reads the API key from
// the Keychain itself (service "kinema", account = the server), so the key
// never passes through this app.
import { spawn } from "node:child_process";
import { childPath, findBinary } from "./tools.ts";

export type PublishRequest = {
	path: string;
	title: string;
	folderId: string;
	versionOf?: string;
	variant?: string;
};

export class PublishError extends Error {
	constructor(
		message: string,
		readonly code: string,
		readonly detail?: unknown,
	) {
		super(message);
		this.name = "PublishError";
	}
}

const ID = /^\w[\w-]{0,127}$/;

/**
 * `kinema upload` arguments. `--project` works with every CLI release (newer
 * ones call it --folder and still accept it); `--variant` only when the
 * installed CLI has it (`withVariant`), otherwise publishWithCli labels the
 * variant afterwards with PATCH /videos/:id.
 */
export function publishArgs(req: PublishRequest, withVariant = true): string[] {
	if (!ID.test(req.folderId)) throw new PublishError("folderId isn't an id", "invalid_options");
	if (req.versionOf !== undefined && !ID.test(req.versionOf)) {
		throw new PublishError("versionOf isn't an id", "invalid_options");
	}
	const variant = req.variant?.trim();
	if (variant !== undefined && (variant.length === 0 || variant.length > 64)) {
		throw new PublishError("variant must be 1-64 characters", "invalid_options");
	}
	const args = ["upload", req.path, "--kind", "cut", "--title", req.title.slice(0, 200), "--json"];
	if (req.versionOf) args.push("--version-of", req.versionOf);
	else args.push("--project", req.folderId);
	if (variant && withVariant) args.push("--variant", variant);
	return args;
}

export type RunResult = { code: number | null; stdout: string; stderr: string };

/** Runs the kinema CLI with the user's own credentials (never the local host's). `signal` kills it. */
export function runCli(
	binary: string,
	args: string[],
	onProgress?: (line: string) => void,
	signal?: AbortSignal,
): Promise<RunResult> {
	const env: NodeJS.ProcessEnv = { ...process.env, PATH: childPath() };
	// Never let the local host's token or address leak into a cloud publish.
	delete env.KINEMA_API_KEY;
	delete env.KINEMA_SERVER;
	delete env.ELECTRON_RUN_AS_NODE;
	// Progress lines four times a second instead of the CLI's 10 s log default
	// (CLI 0.5+; older ones ignore it).
	env.KINEMA_PROGRESS_INTERVAL_MS = "250";
	const child = spawn(binary, args, {
		env,
		stdio: ["ignore", "pipe", "pipe"],
		...(signal ? { signal, killSignal: "SIGINT" as const } : {}),
	});
	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		stdout += chunk;
	});
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
		stderr += chunk;
		for (const line of chunk.split(/[\r\n]/)) if (line.trim()) onProgress?.(line.trim());
	});
	return new Promise((resolve, reject) => {
		child.on("error", reject);
		child.on("close", (code) => resolve({ code, stdout, stderr }));
	});
}

/** The CLI's `--json` result: the whole output when it is one JSON document
 * (the CLI pretty-prints, so it spans lines), else the last top-level object. */
export function parseCliJson(stdout: string): unknown {
	const text = stdout.trim();
	if (!text) return null;
	try {
		return JSON.parse(text);
	} catch {
		const start = text.lastIndexOf("\n{");
		try {
			return JSON.parse(start >= 0 ? text.slice(start + 1) : (text.split("\n").pop() ?? ""));
		} catch {
			return null;
		}
	}
}

function failure(result: RunResult, parsed: unknown): PublishError {
	const err = (parsed as { error?: { message?: string; code?: string } } | null)?.error;
	return new PublishError(
		err?.message ?? (result.stderr.trim().split("\n").pop() || `kinema exited with ${result.code}`),
		err?.code ?? "cli_failed",
		{ exitCode: result.code, stderr: result.stderr.slice(-4000) },
	);
}

type UploadJson = { uploads?: { videoId?: string | null; server?: string; done?: boolean }[] };

export async function publishWithCli(
	req: PublishRequest,
	opts: { onProgress?(line: string): void; binary?: string | null } = {},
): Promise<{ cloudVideoId: string; server: string; upload: unknown }> {
	const binary = opts.binary === undefined ? findBinary("kinema", "KINEMA_CLI") : opts.binary;
	if (!binary) {
		throw new PublishError(
			"The kinema CLI isn't installed. Install it, then run `kinema login --key` once.",
			"cli_missing",
		);
	}
	publishArgs(req); // validate before running anything
	const help = await runCli(binary, ["upload", "--help"]);
	const withVariant = /--variant\b/.test(help.stdout + help.stderr);
	const result = await runCli(binary, publishArgs(req, withVariant), opts.onProgress);
	const parsed = parseCliJson(result.stdout);
	if (result.code !== 0) throw failure(result, parsed);
	const upload = (parsed as UploadJson | null)?.uploads?.[0];
	if (!upload?.videoId || !upload.done) {
		throw new PublishError(
			"The upload didn't finish; run `kinema resume` to continue it.",
			"incomplete",
			parsed,
		);
	}
	const variant = req.variant?.trim();
	if (variant && !withVariant) {
		const label = await runCli(binary, [
			"api",
			"PATCH",
			`/videos/${upload.videoId}`,
			"--data",
			JSON.stringify({ variant }),
			"--json",
		]);
		if (label.code !== 0) throw failure(label, parseCliJson(label.stdout));
	}
	return { cloudVideoId: upload.videoId, server: upload.server ?? "", upload };
}
