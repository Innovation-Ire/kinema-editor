import { chmod, lstat, unlink } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { getRequestListener, type HttpBindings, serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import type { Hono } from "hono";
import type { HostEnv } from "./app.ts";
import type { HostConfig } from "./config.ts";
import type { SessionService } from "./security/sessions.ts";

export async function listenControl(app: Hono<HostEnv>, config: HostConfig, sessions: SessionService) {
	const dir = await lstat(config.dataDir);
	if (!dir.isDirectory() || dir.uid !== process.getuid?.() || dir.mode & 0o077)
		throw new Error("Local agent control requires a private data directory owned by this user");
	const socket = join(config.dataDir, "control.sock");
	const stale = await lstat(socket).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
	});
	if (stale?.isSocket() && stale.uid === dir.uid) await unlink(socket);
	const grant = await sessions.localControl();
	const server = createServer(
		getRequestListener(async (request, bindings) => {
			const { pathname } = new URL(request.url);
			if (
				request.headers.get("x-kinema-control") !== "1" ||
				request.headers.has("origin") ||
				!/^\/api\/editor\/(projects|sequences|jobs|artifacts|model|storage)(\/|$)/.test(pathname)
			)
				return Response.json(
					{ error: { code: "forbidden", message: "Local editor requests only" } },
					{ status: 403, headers: sessions.securityHeaders() },
				);
			request.headers.set("cookie", `${sessions.cookieName}=${grant.token}`);
			request.headers.set("origin", sessions.origin);
			request.headers.set("x-csrf-token", grant.csrfToken);
			return app.fetch(request, bindings as HttpBindings);
		}),
	);
	const close = async () => {
		server.close();
		server.closeAllConnections();
		await sessions.revoke(grant.session.userId, grant.session.id);
	};
	try {
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(socket, resolve);
		});
		await chmod(socket, 0o600);
		return close;
	} catch (error) {
		await close();
		throw error;
	}
}

/** Register last, after all authenticated API handlers. */
export function registerClient(app: Hono<HostEnv>, config: HostConfig) {
	app.all("/api/*", (c) => c.json({ error: { code: "not_found", message: "API route not found" } }, 404));
	app.use("*", async (c, next) => {
		if (!["GET", "HEAD"].includes(c.req.method)) return c.notFound();
		await next();
	});
	app.use("*", serveStatic({ root: config.assetsDir }));
	app.get("*", serveStatic({ root: config.assetsDir, path: "index.html" }));
}

export async function listen(app: Hono<HostEnv>, config: HostConfig, stop: () => Promise<void>) {
	const server = serve({
		fetch: (request, bindings) => app.fetch(request, bindings as HttpBindings),
		hostname: config.bind,
		port: config.port,
	});
	await new Promise<void>((resolve, reject) => {
		if (server.listening) resolve();
		else {
			server.once("listening", resolve);
			server.once("error", reject);
		}
	});
	let stopping: Promise<void> | undefined;
	const shutdown = () =>
		(stopping ??= (async () => {
			server.close();
			await stop();
			if ("closeAllConnections" in server) server.closeAllConnections();
		})());
	process.once("SIGINT", () => {
		void shutdown();
	});
	process.once("SIGTERM", () => {
		void shutdown();
	});
	const utility = process as NodeJS.Process & {
		parentPort?: { on(event: "message", listener: (message: { data?: { type?: string } }) => void): void };
	};
	utility.parentPort?.on("message", (message) => {
		if (message.data?.type === "shutdown") void shutdown();
	});
	return { server, shutdown };
}
