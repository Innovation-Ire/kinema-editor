import { type Context, Hono } from "hono";
import { z } from "zod";
import { MediaError, type MediaRecord, type UploadRecord } from "./contracts.ts";
import type { ApprovedMediaRoots } from "./roots.ts";
import type { MediaService } from "./service.ts";

export type MediaAuthContext = { userId: string };
export type MediaRouteEnv = { Variables: { session: MediaAuthContext } };
export type MediaRouteOptions = {
	roots?: ApprovedMediaRoots;
	media: MediaService<MediaAuthContext>;
	/** Parent must authenticate sessions, enforce CSRF/origin, and rate-limit before this mount. */
	context?: (context: Context<MediaRouteEnv>) => MediaAuthContext;
	list?: (projectId: string, limit: number, afterId: string) => Promise<MediaRecord[]>;
};
const declaration = z
	.object({
		filename: z.string().max(255),
		contentType: z.string().max(100),
		size: z.number().int().positive(),
		checksum: z.string().regex(/^[a-f0-9]{64}$/),
	})
	.strict();
export function publicMedia(record: MediaRecord) {
	return {
		id: record.id,
		projectId: record.projectId,
		filename: record.filename,
		contentType: record.contentType,
		size: record.size,
		fingerprint: record.fingerprint,
		descriptor: record.descriptor,
		streams: record.probe.streams.map(({ index, kind }) => ({ index, kind })),
	};
}
function publicUpload(record: UploadRecord) {
	return {
		id: record.id,
		offset: record.offset,
		size: record.size,
		expiresAt: record.expiresAt,
		mediaId: record.mediaId ?? null,
	};
}
async function boundedBody(request: Request, limit: number): Promise<Uint8Array> {
	if (Number(request.headers.get("content-length") ?? 0) > limit)
		throw new MediaError("size_limit", "Request body exceeds the limit.");
	if (!request.body) return new Uint8Array();
	const reader = request.body.getReader();
	const parts: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) break;
			size += chunk.value.byteLength;
			if (size > limit) {
				await reader.cancel();
				throw new MediaError("size_limit", "Request body exceeds the limit.");
			}
			parts.push(chunk.value);
		}
	} finally {
		reader.releaseLock();
	}
	const result = new Uint8Array(size);
	let offset = 0;
	for (const part of parts) {
		result.set(part, offset);
		offset += part.byteLength;
	}
	return result;
}
/** Mount with app.route('/api/editor', createMediaRoutes(...)), after session middleware. */
export function createMediaRoutes(options: MediaRouteOptions): Hono<MediaRouteEnv> {
	const app = new Hono<MediaRouteEnv>();
	const authenticated = (c: Context<MediaRouteEnv>) => {
		const context = options.context?.(c) ?? c.get("session");
		if (!context?.userId) throw new MediaError("unauthenticated", "Sign in to access media.");
		return { userId: context.userId };
	};
	app.onError((error, c) => {
		if (error instanceof z.ZodError || error instanceof SyntaxError)
			return c.json({ error: { code: "invalid_request", message: "Invalid request fields." } }, 400);
		if (error instanceof MediaError) {
			const status =
				error.code === "unauthenticated"
					? 401
					: error.code === "not_found"
						? 404
						: error.code === "size_limit"
							? 413
							: [
										"offset_conflict",
										"chunk_conflict",
										"changed_media",
										"relink_mismatch",
										"upload_complete",
									].includes(error.code)
								? 409
								: error.code === "upload_expired"
									? 410
									: error.code === "busy"
										? 429
										: error.code.startsWith("invalid") ||
												error.code.includes("checksum") ||
												error.code === "incomplete_upload"
											? 400
											: 500;
			return c.json(
				{ error: { code: error.code, message: status === 500 ? "Media operation failed." : error.message } },
				status,
			);
		}
		// Host authorization errors are safe structured responses, not filesystem diagnostics.
		if ("status" in error && (error.status === 403 || error.status === 404 || error.status === 401))
			return c.json(
				{
					error: { code: error.status === 404 ? "not_found" : "forbidden", message: "Media access denied." },
				},
				error.status,
			);
		return c.json({ error: { code: "media_failed", message: "Media operation failed." } }, 500);
	});
	app.get("/projects/:projectId/media", async (c) => {
		const context = authenticated(c);
		const project = c.req.param("projectId");
		await options.media.options.authorize(context, project, "read");
		if (!options.list)
			return c.json({ error: { code: "unavailable", message: "Media listing is not configured." } }, 503);
		const limit = z.coerce
			.number()
			.int()
			.min(1)
			.max(200)
			.parse(c.req.query("limit") ?? 100);
		const items = await options.list(project, limit, c.req.query("after") ?? "");
		return c.json({
			media: items.map(publicMedia),
			roots: options.roots
				? await options.roots.list(context, project).catch((error: unknown) => {
						if (error && typeof error === "object" && "status" in error && error.status === 403) return [];
						throw error;
					})
				: [],
			nextCursor: items.length === limit ? items.at(-1)?.id : null,
		});
	});
	const localInput = z
		.object({
			rootId: z.string().min(1).max(128),
			relativePath: z.string().min(1).max(2048),
			idempotencyKey: z.string().max(256).optional(),
		})
		.strict();
	const roots = () => {
		if (!options.roots) throw new MediaError("not_found", "Approved roots are not configured.");
		return options.roots;
	};
	app.get("/projects/:projectId/roots", async (c) =>
		c.json({ roots: await roots().list(authenticated(c), c.req.param("projectId")) }),
	);
	app.get("/projects/:projectId/roots/:rootId/entries", async (c) =>
		c.json(
			await roots().entries(
				authenticated(c),
				c.req.param("projectId"),
				c.req.param("rootId"),
				c.req.query("relativePath") ?? "",
			),
		),
	);
	app.post("/projects/:projectId/imports", async (c) => {
		const context = authenticated(c);
		const input = localInput.parse(JSON.parse(new TextDecoder().decode(await boundedBody(c.req.raw, 8192))));
		return c.json(
			publicMedia(
				await roots().import(
					context,
					c.req.param("projectId"),
					input.rootId,
					input.relativePath,
					c.req.raw.signal,
				),
			),
			201,
		);
	});
	app.post("/projects/:projectId/media/:mediaId/relink", async (c) => {
		const context = authenticated(c);
		const input = localInput.parse(JSON.parse(new TextDecoder().decode(await boundedBody(c.req.raw, 8192))));
		return c.json(
			publicMedia(
				await roots().relink(
					context,
					c.req.param("projectId"),
					c.req.param("mediaId"),
					input.rootId,
					input.relativePath,
					c.req.raw.signal,
				),
			),
		);
	});

	app.post("/projects/:projectId/uploads", async (c) => {
		const context = authenticated(c);
		const input = declaration.parse(JSON.parse(new TextDecoder().decode(await boundedBody(c.req.raw, 4096))));
		const upload = await options.media.beginUpload(context, c.req.param("projectId"), input);
		return c.json(publicUpload(upload), 201);
	});
	app.get("/projects/:projectId/uploads/:uploadId", async (c) =>
		c.json(
			publicUpload(
				await options.media.uploadStatus(authenticated(c), c.req.param("projectId"), c.req.param("uploadId")),
			),
		),
	);
	app.put("/projects/:projectId/uploads/:uploadId", async (c) => {
		const context = authenticated(c);
		const project = c.req.param("projectId");
		await options.media.options.authorize(context, project, "import");
		const offset = z.coerce.number().int().nonnegative().parse(c.req.header("Upload-Offset"));
		const bytes = await boundedBody(c.req.raw, 16 * 1024 ** 2);
		const next = await options.media.appendUpload(context, project, c.req.param("uploadId"), offset, bytes);
		c.header("Upload-Offset", String(next));
		return c.json({ offset: next });
	});
	app.post("/projects/:projectId/uploads/:uploadId/complete", async (c) =>
		c.json(
			publicMedia(
				await options.media.finishUpload(
					authenticated(c),
					c.req.param("projectId"),
					c.req.param("uploadId"),
					c.req.raw.signal,
				),
			),
		),
	);
	app.delete("/projects/:projectId/uploads/:uploadId", async (c) => {
		await options.media.cancelUpload(authenticated(c), c.req.param("projectId"), c.req.param("uploadId"));
		return c.body(null, 204);
	});
	app.get("/projects/:projectId/media/:mediaId", async (c) =>
		c.json(
			publicMedia(
				await options.media.resolve(authenticated(c), c.req.param("projectId"), c.req.param("mediaId")),
			),
		),
	);
	app.on(["GET", "HEAD"], "/projects/:projectId/media/:mediaId/playback", (c) =>
		options.media.playback(
			authenticated(c),
			c.req.param("projectId"),
			c.req.param("mediaId"),
			c.req.raw,
			c.req.raw.signal,
		),
	);
	app.on(["GET", "HEAD"], "/projects/:projectId/media/:mediaId/original", (c) =>
		options.media.original(authenticated(c), c.req.param("projectId"), c.req.param("mediaId"), c.req.raw),
	);
	app.get("/projects/:projectId/media/:mediaId/thumbnail", (c) =>
		options.media.thumbnail(
			authenticated(c),
			c.req.param("projectId"),
			c.req.param("mediaId"),
			z.coerce
				.number()
				.finite()
				.parse(c.req.query("time") ?? 0),
			z.coerce
				.number()
				.int()
				.parse(c.req.query("width") ?? 640),
			c.req.raw.signal,
		),
	);
	app.get("/projects/:projectId/media/:mediaId/contact-sheet", async (c) => {
		const result = await options.media.contactSheet(
			authenticated(c),
			c.req.param("projectId"),
			c.req.param("mediaId"),
			z.coerce
				.number()
				.finite()
				.parse(c.req.query("start") ?? 0),
			z.coerce.number().finite().parse(c.req.query("end")),
			z.coerce
				.number()
				.int()
				.parse(c.req.query("count") ?? 12),
			c.req.raw.signal,
		);
		result.image.headers.set("X-Kinema-Frame-Times", JSON.stringify(result.times));
		return result.image;
	});
	app.get("/projects/:projectId/media/:mediaId/transcript", async (c) =>
		c.json(
			await options.media.transcript(
				authenticated(c),
				c.req.param("projectId"),
				c.req.param("mediaId"),
				z.coerce
					.number()
					.finite()
					.parse(c.req.query("start") ?? 0),
				z.coerce
					.number()
					.finite()
					.parse(c.req.query("end") ?? 86400),
			),
		),
	);
	return app;
}
