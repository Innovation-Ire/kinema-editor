// Timeline interchange routes: a video's comments out as timeline markers
// (OTIO, EDL, FCPXML, FCP7 XML, CSV), and an edit's OTIO or EDL in as links
// from the cut to the raw clips it uses. Registry:
// shared/operations/storage.ts; formats and clip matching: apps/worker/timeline/.
//
// Key constraints: videoId resolves through apps/worker/api/enforce.ts. Import
// only matches raw clips the caller can see and only replaces links it can
// see.
import { and, eq, inArray } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { Hono } from "hono";
import type { z } from "zod";
import { normalizeCamera } from "#shared/camera.ts";
import { timelineImportBody, type timelineImportResultSchema } from "#shared/schemas/storage.ts";
import { framesToTimecode } from "#shared/timecode.ts";
import { currentTeam } from "../bootstrap.ts";
import type { Db, VideoRow } from "../db/client.ts";
import { comments, projects, users, videoFiles, videoLinks, videos } from "../db/schema.ts";
import { type AppEnv, apiError, type Principal } from "../http.ts";
import { parseTimeline, writeTimeline } from "../timeline/interchange.ts";
import { matchClips, type RawCandidate } from "../timeline/match.ts";
import { type ParsedClip, type TimelineMarker, TimelineParseError } from "../timeline/types.ts";
import { chunk, getVideoOr404, parseBody, requireWrite, runBatch } from "./access.ts";
import { isDryRun, operationQuery, parseQuery } from "./conventions.ts";
import { videoVisibilityConditions } from "./key-scope.ts";
import { hydrateVideos, parseCamera, toVideoSummary } from "./mappers.ts";
import { emitVideoEvent, folderTeamId, linkedVideoRows, signalVideosChanged } from "./video-store.ts";

export const videoTimelineRoutes = new Hono<AppEnv>();

// GET /videos/:videoId/timeline
videoTimelineRoutes.get("/videos/:videoId/timeline", async (c) => {
	const db = c.var.db;
	const videoId = c.req.param("videoId");
	// The video, its files, its comments and their authors: one round trip.
	const [found, files, rows, authorRows] = await db.batch([
		db.select().from(videos).where(eq(videos.id, videoId)).limit(1),
		db.select().from(videoFiles).where(eq(videoFiles.videoId, videoId)),
		db
			.select()
			.from(comments)
			.where(eq(comments.videoId, videoId))
			.orderBy(comments.timestampSeconds, comments.createdAt),
		db
			.select()
			.from(users)
			.where(
				inArray(
					users.id,
					db.selectDistinct({ id: comments.authorId }).from(comments).where(eq(comments.videoId, videoId)),
				),
			),
	]);
	const video = found[0];
	if (!video) apiError(404, "not_found", "Video not found.");
	const query = parseQuery(c, operationQuery("timeline.export")) as {
		format: string;
		status: "all" | "open" | "resolved";
	};
	const source = files.find((f) => f.role === "source");
	const camera =
		parseCamera(source?.camera) ?? parseCamera(files.find((f) => f.role === "proxy")?.camera) ?? null;
	const authors = new Map(authorRows.map((u) => [u.id, u]));
	const repliesOf = new Map<string, typeof rows>();
	for (const r of rows) {
		if (!r.parentId) continue;
		const list = repliesOf.get(r.parentId) ?? [];
		list.push(r);
		repliesOf.set(r.parentId, list);
	}
	const markers: TimelineMarker[] = rows
		.filter((r) => !r.parentId)
		.filter((r) => query.status === "all" || (query.status === "open" ? !r.resolved : r.resolved))
		.map((r) => {
			const start = r.rangeStart ?? r.timestampSeconds;
			const end = r.rangeEnd ?? start;
			return {
				id: r.id,
				name: r.text.split("\n")[0]?.slice(0, 60) ?? "",
				note: r.text,
				author: authors.get(r.authorId)?.name ?? "Unknown",
				resolved: r.resolved,
				startSeconds: start,
				durationSeconds: Math.max(0, end - start),
				url: null,
				replies: (repliesOf.get(r.id) ?? []).map((reply) => ({
					author: authors.get(reply.authorId)?.name ?? "Unknown",
					text: reply.text,
				})),
			};
		});
	const output = writeTimeline(
		query.format as never,
		{
			title: video.title,
			videoId: video.id,
			filename: source?.filename ?? null,
			frameRate: camera?.frameRate ?? video.frameRate ?? 24,
			durationSeconds: video.durationSeconds,
			camera: camera ? normalizeCamera(camera) : null,
		},
		markers,
	);
	if (typeof output.body !== "string") return c.json(output.body);
	const stem =
		(source?.filename ?? video.title).replace(/\.[^.]+$/, "").replace(/[^\w.-]+/g, "_") || "timeline";
	return c.body(output.body, 200, {
		"Content-Type": output.contentType,
		"Content-Disposition": `attachment; filename="${stem}.${output.extension}"`,
	});
});

/** Raw clips the caller can see, with what matching needs. */
async function rawCandidates(db: Db, principal: Principal): Promise<RawCandidate[]> {
	const team = await currentTeam(db);
	const rows = await db
		.select({
			id: videos.id,
			title: videos.title,
			projectId: videos.projectId,
			durationSeconds: videos.durationSeconds,
			frameRate: videos.frameRate,
			filename: videoFiles.filename,
			camera: videoFiles.camera,
		})
		.from(videos)
		.innerJoin(projects, eq(projects.id, videos.projectId))
		.leftJoin(videoFiles, and(eq(videoFiles.videoId, videos.id), eq(videoFiles.role, "source")))
		.where(
			and(eq(projects.teamId, team.id), eq(videos.kind, "raw"), ...videoVisibilityConditions(principal)),
		);
	return rows.map((r) => {
		const camera = parseCamera(r.camera);
		return {
			videoId: r.id,
			title: r.title,
			filename: r.filename,
			camera: camera ? normalizeCamera(camera) : null,
			durationSeconds: r.durationSeconds,
			frameRate: r.frameRate,
			folderId: r.projectId,
		};
	});
}

// POST /videos/:videoId/timeline
videoTimelineRoutes.post("/videos/:videoId/timeline", async (c) => {
	const { db, user, principal } = c.var;
	requireWrite(user);
	const dryRun = isDryRun(c);
	const cut = await getVideoOr404(db, c.req.param("videoId"));
	if (cut.kind !== "cut")
		apiError(400, "invalid_version", "Only cuts link to raw clips; this is a raw clip.");
	const body = (await parseBody(c, timelineImportBody)) as z.output<typeof timelineImportBody>;

	let parsed: ReturnType<typeof parseTimeline>;
	try {
		parsed = parseTimeline(body.format, body.content, {
			frameRate: body.frameRate ?? cut.frameRate ?? undefined,
		});
	} catch (error: unknown) {
		if (error instanceof TimelineParseError) apiError(400, "invalid_body", `content: ${error.message}`);
		throw error;
	}
	const { matched, unmatched } = matchClips(parsed.clips, await rawCandidates(db, principal));

	const rawIds = [...new Set(matched.map((m) => m.videoId))];
	const rawRows: VideoRow[] = [];
	for (const part of chunk(rawIds))
		rawRows.push(...(await db.select().from(videos).where(inArray(videos.id, part))));
	const rawById = new Map((await hydrateVideos(db, rawRows)).map((v) => [v.id, v]));

	const existing = (
		await db.select({ id: videoLinks.rawId }).from(videoLinks).where(eq(videoLinks.cutId, cut.id))
	).map((r) => r.id);
	// A constrained key replaces only the links it can see.
	const visibleLinked = new Set(
		(await linkedVideoRows(db, principal, cut, Number.MAX_SAFE_INTEGER)).map((v) => v.id),
	);
	const wanted = new Set(rawIds);
	const toRemove =
		body.mode === "replace" ? existing.filter((id) => visibleLinked.has(id) && !wanted.has(id)) : [];
	const existingSet = new Set(existing);
	const toAdd = rawIds.filter((id) => !existingSet.has(id));

	if (!dryRun && (toRemove.length > 0 || toAdd.length > 0)) {
		const now = Date.now();
		const statements: BatchItem<"sqlite">[] = [];
		for (const part of chunk(toRemove)) {
			statements.push(
				db.delete(videoLinks).where(and(eq(videoLinks.cutId, cut.id), inArray(videoLinks.rawId, part))),
			);
		}
		for (const part of chunk(toAdd, 30)) {
			statements.push(
				db
					.insert(videoLinks)
					.values(part.map((rawId) => ({ cutId: cut.id, rawId, createdAt: now })))
					.onConflictDoNothing(),
			);
		}
		await runBatch(db, statements);
		const teamId = await folderTeamId(db, cut.projectId);
		const changed: VideoRow[] = [];
		for (const part of chunk([...toRemove, ...toAdd])) {
			changed.push(...(await db.select().from(videos).where(inArray(videos.id, part))));
		}
		signalVideosChanged(c, teamId, [cut, ...changed]);
		const after = (
			await db.select({ id: videoLinks.rawId }).from(videoLinks).where(eq(videoLinks.cutId, cut.id))
		).map((r) => r.id);
		await emitVideoEvent(c, cut, "video.updated", {
			linkIds: after,
			previous: { linkIds: existing },
			via: "timeline_import",
		});
	}

	const links = await hydrateVideos(db, await linkedVideoRows(db, principal, cut, 5000));
	const clipOut = (clip: ParsedClip) => {
		const rate = { timecodeRate: clip.timecodeRate, dropFrame: clip.dropFrame };
		return {
			name: clip.name,
			reel: clip.reel,
			filename: clip.filename,
			track: clip.track,
			sourceIn: framesToTimecode(clip.sourceIn, rate),
			sourceOut: framesToTimecode(clip.sourceOut, rate),
		};
	};
	const result: z.infer<typeof timelineImportResultSchema> = {
		matched: matched.flatMap((m) => {
			const video = rawById.get(m.videoId);
			return video
				? [
						{
							clip: clipOut(m.clip),
							video: toVideoSummary(video),
							matchedBy: m.matchedBy,
							sourceInSeconds: m.sourceInSeconds,
							sourceOutSeconds: m.sourceOutSeconds,
						},
					]
				: [];
		}),
		unmatched: unmatched.map((u) => ({
			clip: clipOut(u.clip),
			reason: u.reason,
			candidateIds: u.candidates,
		})),
		links,
		applied: !dryRun,
		warnings: parsed.warnings,
	};
	return c.json(result);
});
