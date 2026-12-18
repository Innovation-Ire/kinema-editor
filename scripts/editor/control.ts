import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { stat } from "node:fs/promises";
import { type IncomingMessage, request } from "node:http";
import { basename, extname, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";

const root = fileURLToPath(new URL("../../", import.meta.url));
const socketPath = resolve(process.env.KINEMA_DATA_DIR ?? resolve(root, ".kinema"), "control.sock");
const id = z.string().regex(/^[a-zA-Z0-9:_-]{1,200}$/);
const job = z
	.object({ id, state: z.string(), artifactUrl: z.string().optional(), message: z.string().nullable() })
	.passthrough();

async function call(method: string, path: string, body?: unknown, offset?: number) {
	if (!/^\/[a-zA-Z0-9]/.test(path) || path.length > 4096 || /[\s\\#]/.test(path))
		throw new Error("Expected an editor path such as /projects");
	const data = Buffer.isBuffer(body)
		? body
		: body === undefined
			? undefined
			: Buffer.from(JSON.stringify(body));
	if (data && data.length > 16 * 1024 ** 2) throw new Error("Control payload exceeds 16 MiB");
	const response = await new Promise<IncomingMessage>((accept, reject) => {
		const req = request(
			{
				socketPath,
				path: `/api/editor${path}`,
				method,
				signal: AbortSignal.timeout(600000),
				headers: {
					"x-kinema-control": "1",
					...(data && {
						"content-type": offset === undefined ? "application/json" : "application/octet-stream",
						"content-length": data.length,
					}),
					...(offset !== undefined && { "upload-offset": offset }),
				},
			},
			accept,
		);
		req.on("error", reject);
		req.end(data);
	});
	if ((response.statusCode ?? 500) >= 300) {
		let message = "";
		for await (const chunk of response) message += chunk;
		throw new Error(
			`Kinema ${response.statusCode}: ${JSON.parse(message).error?.message ?? "Request failed"}`,
		);
	}
	return response;
}

export async function editor(method: "GET" | "POST" | "DELETE", path: string, body?: unknown) {
	const res = await call(method, path, body);
	if (res.statusCode === 204) return null;
	if (!res.headers["content-type"]?.includes("application/json")) {
		res.destroy();
		throw new Error("Use download for binary data");
	}
	let json = "";
	for await (const chunk of res) json += chunk;
	return JSON.parse(json) as unknown;
}

export async function upload(project: string, file: string) {
	const types = new Map([
		[".mp4", "video/mp4"],
		[".mov", "video/quicktime"],
		[".m4v", "video/mp4"],
		[".wav", "audio/wav"],
		[".mp3", "audio/mpeg"],
		[".m4a", "audio/mp4"],
		[".webm", "video/webm"],
	]);
	const contentType = types.get(extname(file).toLowerCase());
	const info = await stat(file);
	if (!contentType || !info.isFile() || !info.size) throw new Error("Choose a nonempty video or audio file");
	const base = `/projects/${id.parse(project)}/uploads`;
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(file)) hash.update(chunk);
	const declaration = {
		filename: basename(file),
		size: info.size,
		contentType,
		checksum: hash.digest("hex"),
	};
	const transfer = z
		.object({ id, offset: z.number().int().nonnegative() })
		.parse(await editor("POST", base, declaration));
	const path = `${base}/${transfer.id}`;
	let offset = transfer.offset;
	try {
		for await (const chunk of createReadStream(file, { start: offset, highWaterMark: 8 * 1024 ** 2 })) {
			const res = await call("PUT", path, chunk, offset);
			for await (const _ of res) {
			}
			offset += chunk.length;
			if (Number(res.headers["upload-offset"]) !== offset) throw new Error("Upload offset mismatch");
		}
		return await editor("POST", `${path}/complete`, {});
	} catch (error) {
		await editor("DELETE", path).catch(() => {});
		throw error;
	}
}

export async function waitJob(jobId: string, seconds = 900) {
	const deadline = Date.now() + z.number().int().min(1).max(86400).parse(seconds) * 1000;
	while (Date.now() < deadline) {
		const result = job.parse(await editor("GET", `/jobs/${id.parse(jobId)}`));
		if (["published", "failed", "cancelled", "awaiting_clarification", "completed"].includes(result.state))
			return result;
		await delay(1000);
	}
	throw new Error("Wait timed out. The job was not cancelled.");
}

export async function download(path: string, file: string) {
	const res = await call("GET", path.replace(/^\/api\/editor\//, "/"));
	await pipeline(res, createWriteStream(file, { flags: "wx", mode: 0o600 }));
	return { file, bytes: (await stat(file)).size };
}

async function verifyModel() {
	const model = z
		.object({ status: z.string(), backgroundAuthorized: z.boolean(), verifiedAt: z.string().nullable() })
		.parse(await editor("GET", "/model"));
	if (model.status !== "connected" || !model.backgroundAuthorized)
		throw new Error("Connect ChatGPT and allow background processing in Settings → Connections");
	if (!model.verifiedAt) await editor("POST", "/model/verify", {});
}

export async function cut(
	project: string,
	name: string,
	brief: string,
	file: string,
	key: string = randomUUID(),
) {
	await verifyModel();
	const created = z.object({ id, job }).parse(
		await editor("POST", `/projects/${id.parse(project)}/sequences`, {
			name,
			brief,
			idempotencyKey: id.parse(key),
		}),
	);
	const result = await waitJob(created.job.id, 1800);
	if (result.state !== "published" || !result.artifactUrl)
		throw new Error(result.message ?? `Check sequence ${created.id}, job ${result.id}`);
	return {
		sequence: created.id,
		revision: result.revisionId,
		job: result.id,
		...(await download(result.artifactUrl, file)),
	};
}

export async function agent(
	sequence: string,
	revision: string,
	action: "ask" | "edit",
	text: string,
	key: string = randomUUID(),
) {
	await verifyModel();
	return editor("POST", `/sequences/${id.parse(sequence)}/requests`, {
		action,
		expectedRevisionId: id.parse(revision),
		text,
		idempotencyKey: id.parse(key),
	});
}

export async function exportMp4(
	sequence: string,
	revision: string,
	file: string,
	key: string = randomUUID(),
) {
	const base = `/sequences/${id.parse(sequence)}/exports`;
	const input = { revisionId: id.parse(revision), format: "mp4" };
	const check = z
		.object({ id, blockers: z.array(z.string()), warnings: z.array(z.unknown()) })
		.parse(await editor("POST", `${base}/preflight`, input));
	if (check.blockers.length || check.warnings.length)
		throw new Error(`Review export preflight: ${JSON.stringify(check)}`);
	const queued = job.parse(
		await editor("POST", base, {
			...input,
			preflightId: check.id,
			fullOriginalConsent: false,
			acceptedWarnings: [],
			idempotencyKey: id.parse(key),
		}),
	);
	const result = await waitJob(queued.id);
	if (result.state !== "published" || !result.artifactUrl)
		throw new Error(result.message ?? `Check job ${queued.id}`);
	return { ...(await download(result.artifactUrl, file)), job: result.id };
}

async function main([command, ...args]: string[]) {
	const [a = "", b = "", c = "", d] = args;
	switch (command) {
		case "start":
			process.chdir(root);
			process.argv.push("--control");
			await import(pathToFileURL(resolve(root, "dist/host/main.mjs")).href);
			return;
		case "status":
			return editor("GET", "/model");
		case "GET":
		case "DELETE":
			return editor(command, a);
		case "POST": {
			let data = b || "{}";
			if (data === "-") {
				data = "";
				for await (const chunk of process.stdin) {
					data += chunk;
					if (data.length > 16 * 1024 ** 2) throw new Error("JSON too large");
				}
			}
			return editor("POST", a, JSON.parse(data));
		}
		case "upload":
			return upload(a, b);
		case "download":
			return download(a, b);
		case "wait":
			return waitJob(a, b ? Number(b) : undefined);
		case "cut":
			if (!d) throw new Error("Use cut PROJECT NAME BRIEF FILE [KEY]");
			return cut(a, b, c, d, args[4]);
		case "ask":
		case "edit":
			return agent(a, b, command, c, d);
		case "export":
			return exportMp4(a, b, c, d);
		default:
			throw new Error(
				"Use start, status, GET, POST, DELETE, upload, download, cut, ask, edit, wait or export. See docs/editor-control.md",
			);
	}
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		const result = await main(process.argv.slice(2));
		if (result !== undefined) process.stdout.write(`${JSON.stringify(result)}\n`);
	} catch (error) {
		console.error(error instanceof Error ? error.message : "Control failed");
		process.exitCode = 1;
	}
}
