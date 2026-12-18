import { type FileHandle, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Hono } from "hono";
import { MediaError } from "../media/contracts.ts";
import { fingerprint, openContained, within } from "../media/files.ts";
import type { MediaRouteEnv } from "../media/routes.ts";
import { serveFile } from "../media/service.ts";

export type ArtifactRepository = {
	pool: {
		query<T extends Record<string, unknown> = Record<string, unknown>>(
			sql: string,
			values?: unknown[],
		): Promise<{ rows: T[]; rowCount: number | null }>;
	};
};
export type ArtifactRouteOptions = {
	repository: ArtifactRepository;
	root: string;
	assertProjectAccess: (
		db: ArtifactRepository["pool"],
		userId: string,
		projectId: string,
		action: "read" | "download",
	) => Promise<void>;
};
type Entry = { path: string; size: number; checksum?: string };
function safePath(value: unknown): string {
	if (
		typeof value !== "string" ||
		!value ||
		Buffer.byteLength(value) > 4096 ||
		value.split("/").some((part) => !part || part === "." || part === "..") ||
		[...value].some((c) => c === "\\" || c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) ||
		/^[A-Za-z]:/.test(value)
	)
		throw new MediaError("invalid_package", "Unsafe package path.");
	return value;
}
function header(name: string, size: number, type = "0"): Buffer {
	const block = Buffer.alloc(512);
	block.write(name, 0, 100, "utf8");
	const octal = (value: number, offset: number, length: number) =>
		block.write(`${value.toString(8).padStart(length - 1, "0")}\0`, offset, length, "ascii");
	octal(0o600, 100, 8);
	octal(0, 108, 8);
	octal(0, 116, 8);
	octal(size, 124, 12);
	octal(0, 136, 12);
	block.fill(32, 148, 156);
	block.write(type, 156);
	block.write("ustar\0", 257);
	block.write("00", 263);
	const sum = block.reduce((total, byte) => total + byte, 0);
	block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
	return block;
}
function pax(key: string, value: string): string {
	const body = ` ${key}=${value}\n`;
	let length = Buffer.byteLength(body) + 1;
	while (length !== Buffer.byteLength(body) + String(length).length)
		length = Buffer.byteLength(body) + String(length).length;
	return `${length}${body}`;
}
const padding = (size: number) => Buffer.alloc((512 - (size % 512)) % 512);
async function openEntry(directory: string, entry: Entry): Promise<FileHandle> {
	const handle = await openContained(join(directory, entry.path), [directory]);
	try {
		if (
			(await handle.stat()).size !== entry.size ||
			(entry.checksum && (await fingerprint(handle)) !== entry.checksum)
		)
			throw new MediaError("changed_artifact", "Artifact bytes changed.");
		return handle;
	} catch (error) {
		await handle.close();
		throw error;
	}
}
async function* tar(
	directory: string,
	entries: Entry[],
	authorize: () => Promise<void>,
	signal: AbortSignal,
): AsyncGenerator<Uint8Array> {
	let serial = 0;
	for (const entry of entries) {
		signal.throwIfAborted();
		await authorize();
		const handle = await openEntry(directory, entry);
		try {
			const extended = Buffer.from(pax("path", entry.path) + pax("size", String(entry.size)));
			yield header(`PaxHeaders/${serial}`, extended.length, "x");
			yield extended;
			yield padding(extended.length);
			yield header(`entry-${serial++}`, entry.size > 0o77777777777 ? 0 : entry.size);
			let position = 0;
			while (position < entry.size) {
				signal.throwIfAborted();
				const buffer = Buffer.allocUnsafe(Math.min(1024 * 1024, entry.size - position));
				const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
				if (!bytesRead) throw new MediaError("changed_artifact", "Artifact ended early.");
				position += bytesRead;
				yield buffer.subarray(0, bytesRead);
			}
			yield padding(entry.size);
		} finally {
			await handle.close();
		}
	}
	yield Buffer.alloc(1024);
}
function streaming(iterator: AsyncGenerator<Uint8Array>): ReadableStream<Uint8Array> {
	return new ReadableStream(
		{
			async pull(controller) {
				try {
					const next = await iterator.next();
					if (next.done) controller.close();
					else controller.enqueue(next.value);
				} catch (error) {
					await iterator.return(undefined);
					controller.error(error);
				}
			},
			async cancel() {
				await iterator.return(undefined);
			},
		},
		{ highWaterMark: 0 },
	);
}
/** Mount at /api/editor after the host session middleware; accepts HostRepository structurally. */
export function createArtifactRoutes(options: ArtifactRouteOptions): Hono<MediaRouteEnv> {
	const app = new Hono<MediaRouteEnv>();
	app.onError((error, c) => {
		const status =
			"status" in error && [401, 403, 404].includes(Number(error.status))
				? Number(error.status)
				: error instanceof MediaError && error.code === "not_found"
					? 404
					: 500;
		return c.json(
			{
				error: {
					code: status === 500 ? "artifact_unavailable" : status === 404 ? "not_found" : "forbidden",
					message: status === 500 ? "Artifact is unavailable." : "Artifact access denied.",
				},
			},
			status as 401 | 403 | 404 | 500,
		);
	});
	const handle = async (c: import("hono").Context<MediaRouteEnv>) => {
		const session = c.get("session");
		if (!session?.userId)
			return c.json({ error: { code: "unauthenticated", message: "Sign in to access artifacts." } }, 401);
		const row = (
			await options.repository.pool.query(
				`SELECT a.*,s.project_id FROM host_artifacts a JOIN host_jobs j ON j.id=a.job_id JOIN host_sequences s ON s.id=j.sequence_id WHERE a.id=$1 AND a.validation->>'valid'='true'`,
				[c.req.param("id")],
			)
		).rows[0];
		if (!row) throw new MediaError("not_found", "Artifact not found.");
		const projectId = String(row.project_id);
		const portable = (row.profile as { format?: string })?.format === "portable";
		const authorize = async () => {
			await options.assertProjectAccess(options.repository.pool, session.userId, projectId, "read");
			if (portable)
				await options.assertProjectAccess(options.repository.pool, session.userId, projectId, "download");
		};
		await authorize();
		const root = await realpath(options.root);
		const path = await realpath(String(row.local_path));
		if (!within(root, path)) throw new MediaError("outside_root", "Artifact is outside managed storage.");
		const directory = dirname(path);
		const timeline = await openContained(path, [root]);
		let size: number;
		try {
			size = (await timeline.stat()).size;
			if ((await fingerprint(timeline)) !== row.sha256)
				throw new MediaError("changed_artifact", "Artifact checksum differs.");
		} finally {
			await timeline.close();
		}
		if (!portable) {
			if (c.req.param("file") !== undefined) throw new MediaError("not_found", "Package file not found.");
			await authorize();
			const format = (row.profile as { format?: string })?.format;
			const response = await serveFile(
				c.req.raw,
				path,
				format === "otio" ? "application/json" : "video/mp4",
				[root],
			);
			if (format === "otio")
				response.headers.set("Content-Disposition", 'attachment; filename="timeline.otio"');
			return response;
		}
		const manifestHandle = await openContained(join(directory, "manifest.json"), [directory]);
		let manifest: { media: { path: string; checksum: string; bytes: number }[] };
		let manifestSize: number;
		let manifestChecksum: string;
		try {
			manifestSize = (await manifestHandle.stat()).size;
			if (manifestSize > 4 * 1024 ** 2) throw new Error("Manifest limit");
			manifestChecksum = await fingerprint(manifestHandle);
			manifest = JSON.parse(await manifestHandle.readFile("utf8"));
		} finally {
			await manifestHandle.close();
		}
		if (!Array.isArray(manifest.media) || manifest.media.length > 10000) throw new Error("Invalid manifest");
		const entries: Entry[] = [
			{ path: "timeline.otio", size, checksum: String(row.sha256) },
			{ path: "manifest.json", size: manifestSize, checksum: manifestChecksum },
		];
		const seen = new Map<string, Entry>();
		for (const item of manifest.media) {
			const name = safePath(item.path);
			if (
				!name.startsWith("media/") ||
				!/^[a-f0-9]{64}$/.test(item.checksum) ||
				!Number.isSafeInteger(item.bytes) ||
				item.bytes < 0
			)
				throw new Error("Invalid manifest entry");
			const prior = seen.get(name);
			if (prior && (prior.checksum !== item.checksum || prior.size !== item.bytes))
				throw new Error("Conflicting manifest entries");
			if (!prior) {
				const entry = { path: name, size: item.bytes, checksum: item.checksum };
				seen.set(name, entry);
				entries.push(entry);
			}
		}
		for (const entry of entries) {
			await authorize();
			const file = await openEntry(directory, entry);
			await file.close();
		}
		const requested = c.req.param("file");
		if (requested !== undefined) {
			const name = safePath(requested);
			const entry = entries.find((item) => item.path === name);
			if (!entry) throw new MediaError("not_found", "Package file not found.");
			await authorize();
			return serveFile(
				c.req.raw,
				resolve(directory, name),
				name.endsWith(".otio") || name === "manifest.json" ? "application/json" : "application/octet-stream",
				[directory],
			);
		}
		const headers = {
			"Content-Type": "application/x-tar",
			"Content-Disposition": 'attachment; filename="kinema-portable.tar"',
			"Cache-Control": "private, no-store",
			"X-Content-Type-Options": "nosniff",
		};
		return new Response(
			c.req.method === "HEAD" ? null : streaming(tar(directory, entries, authorize, c.req.raw.signal)),
			{ headers },
		);
	};
	app.on(["GET", "HEAD"], "/artifacts/:id", handle);
	app.on(["GET", "HEAD"], "/artifacts/:id/files/:file{.+}", handle);
	return app;
}
