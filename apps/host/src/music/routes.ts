import { Hono } from "hono";
import { z } from "zod";
import type { Queryable } from "../db/pool.ts";
import { HostError } from "../db/repository.ts";
import { MediaError } from "../media/contracts.ts";
import { type MediaAuthContext, type MediaRouteEnv, publicMedia } from "../media/routes.ts";
import type { MediaService } from "../media/service.ts";
import { MusicImporter, type MusicImportOptions } from "./import.ts";
import { boundedJson, MusicError, musicId, OpenverseMusic } from "./openverse.ts";

export function createMusicRoutes(options: {
	media: MediaService<MediaAuthContext>;
	database: Queryable;
	directory: string;
	catalog?: OpenverseMusic;
	request?: MusicImportOptions<MediaAuthContext>["request"];
}) {
	const catalog = options.catalog ?? new OpenverseMusic();
	const importer = new MusicImporter({
		...options,
		catalog,
		async saveProvenance(record, provenance) {
			const saved = await options.database.query(
				`UPDATE host_media SET metadata=jsonb_set(metadata,'{musicProvenance}',
				COALESCE(metadata->'musicProvenance','{}'::jsonb) || jsonb_build_object($3::text,$4::jsonb))
				WHERE project_id=$1 AND id=$2 AND kind='original'`,
				[record.projectId, record.id, provenance.id, JSON.stringify(provenance)],
			);
			if (saved.rowCount !== 1) throw new HostError("not_found", "Imported music was removed", 404);
		},
	});
	const app = new Hono<MediaRouteEnv>();
	app.onError((error, c) => {
		if (error instanceof MusicError) {
			if (error.retryAfter) c.header("Retry-After", String(error.retryAfter));
			return c.json({ error: { code: error.code, message: error.message } }, error.status);
		}
		if (error instanceof HostError)
			return c.json({ error: { code: error.code, message: error.message } }, error.status as 400);
		if (error instanceof z.ZodError || error instanceof SyntaxError)
			return c.json({ error: { code: "invalid_request", message: "Invalid music request." } }, 400);
		if (error instanceof MediaError && error.code.startsWith("invalid"))
			return c.json({ error: { code: error.code, message: error.message } }, 400);
		return c.json({ error: { code: "music_failed", message: "Music operation failed." } }, 502);
	});
	// Mounted under the host's session, CSRF and rate-limit middleware.
	app.use("*", async (c, next) => {
		if (!c.get("session")?.userId) throw new HostError("unauthenticated", "Sign in to access music", 401);
		await next();
	});
	app.get("/projects/:projectId/music/search", async (c) => {
		await options.media.options.authorize(c.get("session"), c.req.param("projectId"), "read");
		return c.json(
			await catalog.search(c.req.query("q") ?? "", Number(c.req.query("page") ?? 1), c.req.raw.signal),
		);
	});
	app.post("/projects/:projectId/music/imports", async (c) => {
		await options.media.options.authorize(c.get("session"), c.req.param("projectId"), "import");
		if (!c.req.raw.body) throw new HostError("invalid_request", "A music track ID is required", 400);
		const input = z
			.object({ id: musicId })
			.strict()
			.parse(await boundedJson(new Response(c.req.raw.body), 1024));
		const result = await importer.import(
			c.get("session"),
			c.req.param("projectId"),
			input.id,
			c.req.raw.signal,
		);
		return c.json({ media: publicMedia(result.record), provenance: result.provenance }, 201);
	});
	app.get("/projects/:projectId/music/imports/:mediaId", async (c) => {
		await options.media.options.authorize(c.get("session"), c.req.param("projectId"), "read");
		const row = (
			await options.database.query(
				"SELECT metadata->'musicProvenance' AS provenance,sha256 FROM host_media WHERE project_id=$1 AND id=$2 AND kind='original'",
				[c.req.param("projectId"), c.req.param("mediaId")],
			)
		).rows[0];
		if (!row?.provenance) throw new HostError("not_found", "Music provenance not found", 404);
		return c.json({ mediaId: c.req.param("mediaId"), fingerprint: row.sha256, provenance: row.provenance });
	});
	return app;
}
