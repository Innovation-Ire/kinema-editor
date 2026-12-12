// Quality checks (QC): a video's latest report, re-running it, the team-wide
// list of results and the team's QC profile. Registry: shared/operations/qc.ts.
// Running and recording: apps/worker/qc/.
import { and, desc, eq, inArray, type SQL, sql } from "drizzle-orm";
import { Hono } from "hono";
import type { z } from "zod";
import { VIDEO_KINDS } from "#shared/contract.ts";
import { type listQcQuery, runQcBody, updateQcProfileBody } from "#shared/operations/qc.ts";
import { QC_CHECK_IDS, QC_SUMMARIES } from "#shared/qc.ts";
import { splitList } from "#shared/query.ts";
import { currentTeam } from "../bootstrap.ts";
import { qcRuns } from "../db/schema/qc.ts";
import { projects, videos } from "../db/schema.ts";
import { type AppEnv, apiError } from "../http.ts";
import { enqueueQc } from "../qc/jobs.ts";
import { resolveQcRunner } from "../qc/runner.ts";
import {
	expireStaleRuns,
	loadProfile,
	loadQcState,
	mergeProfile,
	saveProfile,
	toQcBadge,
	toQcReport,
	toQcRun,
} from "../qc/store.ts";
import { getVideoOr404, parseBody, requireAdmin, requireWrite } from "./access.ts";
import {
	checkIfMatch,
	cursorOffset,
	etagOf,
	offsetPage,
	operationQuery,
	parseQuery,
	setEtag,
} from "./conventions.ts";
import { folderSubtreeSql } from "./folder-scope.ts";
import { videoVisibilityConditions } from "./key-scope.ts";
import { hydrateVideos, toVideoSummary } from "./mappers.ts";

export const qcRoutes = new Hono<AppEnv>();

/** A comma list of allowed values; 400 invalid_query naming the field otherwise. */
function enumList<const T extends string>(
	value: string | undefined,
	allowed: readonly T[],
	field: string,
): T[] {
	const values = splitList(value);
	const bad = values.find((v) => !(allowed as readonly string[]).includes(v));
	if (bad) apiError(400, "invalid_query", `${field}: "${bad}" isn't one of ${allowed.join(", ")}.`);
	return values as T[];
}

// GET /api/videos/:videoId/qc -> { report, run }
qcRoutes.get("/videos/:videoId/qc", async (c) => {
	const { video, run, report } = await loadQcState(c.var.db, c.req.param("videoId"));
	if (!video) apiError(404, "not_found", "Video not found.");
	return c.json({ report: report ? toQcReport(report) : null, run: run ? toQcRun(run) : null });
});

// POST /api/videos/:videoId/qc runQcBody -> 202 { run }
qcRoutes.post("/videos/:videoId/qc", async (c) => {
	const { db, principal } = c.var;
	requireWrite(principal.user);
	const video = await getVideoOr404(db, c.req.param("videoId"));
	// The body is optional: a bare POST checks the default file.
	const hasBody = (c.req.header("content-length") ?? "0") !== "0" || !!c.req.header("content-type");
	const body = hasBody ? await parseBody(c, runQcBody) : {};
	if (!resolveQcRunner(c.env)) {
		apiError(503, "qc_not_configured", "Quality checks are off on this server.");
	}
	await expireStaleRuns(db, video.id);
	const result = await enqueueQc(c.env, db, {
		videoId: video.id,
		trigger: "manual",
		role: body.role,
		actor: { userId: principal.user.id, keyId: principal.key?.id ?? null },
	});
	if ("notReady" in result) {
		const which = result.notReady ? `The ${result.notReady} file isn't` : "No file is";
		apiError(409, "not_ready", `${which} uploaded yet.`, { hint: "Upload a file, then run the checks." });
	}
	return c.json({ run: toQcRun(result.run) }, 202);
});

// GET /api/qc -> { data: [{ video, qc }], nextCursor }
qcRoutes.get("/qc", async (c) => {
	const { db, principal } = c.var;
	const query = parseQuery(c, operationQuery("qc.list")) as z.output<typeof listQcQuery>;
	const statuses = enumList(query.status, QC_SUMMARIES, "status");
	const checks = enumList(query.check, QC_CHECK_IDS, "check");
	const kinds = enumList(query.kind, VIDEO_KINDS, "kind");
	const offset = cursorOffset(query.cursor);
	const team = await currentTeam(db);

	const conditions: SQL[] = [
		eq(qcRuns.latest, true),
		eq(projects.teamId, team.id),
		...videoVisibilityConditions(principal),
	];
	if (statuses.length > 0) conditions.push(inArray(qcRuns.summary, statuses));
	if (kinds.length > 0) conditions.push(inArray(videos.kind, kinds));
	if (query.folder) conditions.push(eq(videos.projectId, query.folder));
	if (query.ancestor) {
		conditions.push(sql`${videos.projectId} in (${folderSubtreeSql(query.ancestor)})`);
	}
	if (checks.length > 0) {
		const wanted = JSON.stringify(checks);
		conditions.push(sql`exists (
			select 1 from json_each(coalesce(${qcRuns.failing}, '[]')) f where f.value in (select value from json_each(${wanted}))
			union all
			select 1 from json_each(coalesce(${qcRuns.warning}, '[]')) w where w.value in (select value from json_each(${wanted}))
		)`);
	}

	const rows = await db
		.select({ run: qcRuns, video: videos })
		.from(qcRuns)
		.innerJoin(videos, eq(videos.id, qcRuns.videoId))
		.innerJoin(projects, eq(projects.id, videos.projectId))
		.where(and(...conditions))
		.orderBy(desc(qcRuns.completedAt), desc(qcRuns.id))
		.limit(query.limit + 1)
		.offset(offset);
	const page = offsetPage(rows, query.limit, offset);
	const hydrated = await hydrateVideos(
		db,
		page.data.map((r) => r.video),
	);
	const data = page.data.flatMap((r, i) => {
		const badge = toQcBadge(r.run);
		const video = hydrated[i];
		return badge && video ? [{ video: toVideoSummary(video), qc: badge }] : [];
	});
	return c.json({ data, nextCursor: page.nextCursor });
});

// GET /api/qc/profile -> { profile, isDefault, updatedAt, etag }
qcRoutes.get("/qc/profile", async (c) => {
	const db = c.var.db;
	const team = await currentTeam(db);
	const stored = await loadProfile(db, team.id);
	const etag = etagOf(stored.updatedAt ?? 0);
	setEtag(c, etag);
	return c.json({ ...stored, etag });
});

// PATCH /api/qc/profile updateQcProfileBody -> { profile, isDefault, updatedAt, etag }
qcRoutes.patch("/qc/profile", async (c) => {
	const { db, principal } = c.var;
	requireAdmin(principal.user);
	const body = await parseBody(c, updateQcProfileBody);
	const team = await currentTeam(db);
	const current = await loadProfile(db, team.id);
	checkIfMatch(c, etagOf(current.updatedAt ?? 0));
	const profile = mergeProfile(current.profile, body);
	const now = Math.max(Date.now(), (current.updatedAt ?? 0) + 1);
	const saved = await saveProfile(db, {
		teamId: team.id,
		profile,
		userId: principal.user.id,
		now,
		expectedUpdatedAt: current.updatedAt,
	});
	if (!saved) apiError(409, "conflict", "Someone else changed the QC profile just now.");
	const etag = etagOf(now);
	setEtag(c, etag);
	return c.json({ profile, isDefault: false, updatedAt: now, etag });
});
