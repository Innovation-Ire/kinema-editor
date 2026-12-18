import { type HttpBindings, serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import type { Hono } from "hono";
import type { HostEnv } from "./app.ts";
import type { HostConfig } from "./config.ts";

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
