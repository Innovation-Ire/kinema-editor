// Storage dashboard routes: bytes and monthly cost by storage class, video
// kind, role and folder, for the team or one folder's subtree. Registry:
// shared/operations/storage.ts; rates: shared/storage-rates.ts. The other
// storage routes: storage classes, verification and jobs in
// storage-classes.ts; the lifecycle policy in storage-policy.ts; clip export
// in clips.ts; timeline interchange in video-timeline.ts.
//
// Key constraints: folderId resolves through apps/worker/api/enforce.ts; the
// team-wide dashboard filters to the caller's folders and kinds.
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { Hono } from "hono";
import { type FileRole, STORAGE_CLASSES, type StorageClass, VIDEO_KINDS } from "#shared/contract.ts";
import type { StorageReport } from "#shared/schemas/storage.ts";
import { r2MonthlyCost, r2StandardRate, STORAGE_RATES } from "#shared/storage-rates.ts";
import { currentTeam } from "../bootstrap.ts";
import type { Db } from "../db/client.ts";
import { storageJobs } from "../db/schema/storage.ts";
import { projects, videoFiles, videos } from "../db/schema.ts";
import { type AppEnv, apiError, type Principal } from "../http.ts";
import { subtreeIn, visibleFoldersIn } from "./folder-scope.ts";
import { trimPath, videoVisibilityConditions } from "./key-scope.ts";
import { breadcrumbsFromMap } from "./mappers.ts";

export const storageRoutes = new Hono<AppEnv>();

// ---------------------------------------------------------------------------
// Dashboard

type Usage = { bytes: number; files: number };
type FolderUsage = { standard: number; ia: number; files: number };

const add = (into: Usage, bytes: number, files: number) => {
	into.bytes += bytes;
	into.files += files;
};

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * The storage report for the team, or for one folder's subtree (scopeId).
 * Every query runs in one D1 batch (one round trip). null when scopeId names
 * no folder.
 */
export async function buildStorageReport(
	db: Db,
	principal: Principal,
	scopeId: string | null,
	now = Date.now(),
): Promise<StorageReport | null> {
	const team = await currentTeam(db);
	const folderRows = db.select().from(projects).where(eq(projects.teamId, team.id));
	const fileQuery = db
		.select({
			projectId: videos.projectId,
			kind: videos.kind,
			role: videoFiles.role,
			storageClass: videoFiles.storageClass,
			bytes: sql<number>`coalesce(sum(${videoFiles.sizeBytes}), 0)`,
			files: sql<number>`count(*)`,
		})
		.from(videoFiles)
		.innerJoin(videos, eq(videos.id, videoFiles.videoId))
		.innerJoin(projects, eq(projects.id, videos.projectId))
		.where(
			and(
				eq(projects.teamId, team.id),
				eq(videoFiles.status, "ready"),
				...videoVisibilityConditions(principal),
			),
		)
		.groupBy(videos.projectId, videos.kind, videoFiles.role, videoFiles.storageClass);
	// Mux: minutes encoded, by tier.
	const muxQuery = db
		.select({
			projectId: videos.projectId,
			tier: videos.resolutionTier,
			assets: sql<number>`count(*)`,
			seconds: sql<number>`coalesce(sum(${videos.durationSeconds}), 0)`,
		})
		.from(videos)
		.innerJoin(projects, eq(projects.id, videos.projectId))
		.where(
			and(
				eq(projects.teamId, team.id),
				isNotNull(videos.muxAssetId),
				...videoVisibilityConditions(principal),
			),
		)
		.groupBy(videos.projectId, videos.resolutionTier);
	const jobQuery = db
		.select({ projectId: videos.projectId })
		.from(storageJobs)
		.innerJoin(videos, eq(videos.id, storageJobs.videoId))
		.where(and(inArray(storageJobs.status, ["queued", "running"]), ...videoVisibilityConditions(principal)));
	const [folderList, fileRows, muxRows, jobRows] = await db.batch([
		folderRows,
		fileQuery,
		muxQuery,
		jobQuery,
	]);

	const byId = new Map(folderList.map((r) => [r.id, r]));
	// The handler's folder lookup used to be its own query; the scope is one of
	// the team's folders (a folder elsewhere is as missing as a deleted one).
	const scope = scopeId === null ? null : (byId.get(scopeId) ?? null);
	if (scopeId !== null && !scope) return null;
	const visible = visibleFoldersIn(byId, principal);
	const inScope = scope ? subtreeIn(byId, [scope.id]) : null;

	const totals: Usage = { bytes: 0, files: 0 };
	const byClass = new Map<StorageClass, Usage>(STORAGE_CLASSES.map((k) => [k, { bytes: 0, files: 0 }]));
	const byKind = new Map(VIDEO_KINDS.map((k) => [k, { bytes: 0, files: 0 }]));
	const byRole = new Map<FileRole, Usage>([
		["source", { bytes: 0, files: 0 }],
		["proxy", { bytes: 0, files: 0 }],
	]);
	/** Per folder, summed over its subtree. */
	const perFolder = new Map<string, FolderUsage>();
	for (const row of fileRows) {
		if (inScope && !inScope.has(row.projectId)) continue;
		const bytes = Number(row.bytes);
		const files = Number(row.files);
		add(totals, bytes, files);
		add(byClass.get(row.storageClass) ?? { bytes: 0, files: 0 }, bytes, files);
		add(byKind.get(row.kind) ?? { bytes: 0, files: 0 }, bytes, files);
		add(byRole.get(row.role) ?? { bytes: 0, files: 0 }, bytes, files);
		// Add to the folder and every folder above it.
		const seen = new Set<string>();
		let id: string | null = row.projectId;
		while (id && !seen.has(id)) {
			seen.add(id);
			const usage = perFolder.get(id) ?? { standard: 0, ia: 0, files: 0 };
			if (row.storageClass === "InfrequentAccess") usage.ia += bytes;
			else usage.standard += bytes;
			usage.files += files;
			perFolder.set(id, usage);
			id = byId.get(id)?.parentId ?? null;
		}
	}

	const rate = r2StandardRate(now);
	const standardBytes = byClass.get("Standard")?.bytes ?? 0;
	const iaBytes = byClass.get("InfrequentAccess")?.bytes ?? 0;

	// The folders listed: the scope's children, or the caller's top folders.
	const listed = [...byId.values()].filter((p) => {
		if (visible && !visible.has(p.id)) return false;
		if (scope) return p.parentId === scope.id;
		return !p.parentId || (visible !== null && !visible.has(p.parentId));
	});
	const folders = listed
		.map((p) => {
			const u = perFolder.get(p.id) ?? { standard: 0, ia: 0, files: 0 };
			return {
				folder: { id: p.id, name: p.name },
				bytes: u.standard + u.ia,
				files: u.files,
				standardBytes: u.standard,
				infrequentAccessBytes: u.ia,
				monthlyCost: r2MonthlyCost(u.standard, u.ia, rate),
			};
		})
		.sort((a, b) => b.bytes - a.bytes || a.folder.name.localeCompare(b.folder.name))
		.slice(0, 50);

	const minutes = { "1080p": 0, "2160p": 0 };
	let assets = 0;
	for (const row of muxRows) {
		if (inScope && !inScope.has(row.projectId)) continue;
		assets += Number(row.assets);
		minutes[row.tier] += Number(row.seconds) / 60;
	}
	const muxMonthly = round2(
		minutes["1080p"] * STORAGE_RATES.mux.storagePerMinuteMonth["1080p"] +
			minutes["2160p"] * STORAGE_RATES.mux.storagePerMinuteMonth["2160p"],
	);

	const pendingJobs = jobRows.filter((r) => !inScope || inScope.has(r.projectId)).length;

	const r2Monthly = r2MonthlyCost(standardBytes, iaBytes, rate);
	return {
		scope: {
			folder: scope
				? { id: scope.id, name: scope.name, path: trimPath(breadcrumbsFromMap(byId, scope.id), visible) }
				: null,
		},
		totals,
		byClass: STORAGE_CLASSES.map((storageClass) => {
			const u = byClass.get(storageClass) ?? { bytes: 0, files: 0 };
			return {
				storageClass,
				...u,
				monthlyCost:
					storageClass === "Standard" ? r2MonthlyCost(u.bytes, 0, rate) : r2MonthlyCost(0, u.bytes, rate),
			};
		}),
		byKind: VIDEO_KINDS.map((kind) => ({ kind, ...(byKind.get(kind) ?? { bytes: 0, files: 0 }) })),
		byRole: (["source", "proxy"] as const).map((role) => ({
			role,
			...(byRole.get(role) ?? { bytes: 0, files: 0 }),
		})),
		folders,
		cost: {
			currency: "USD",
			r2Monthly,
			r2MonthlyAfterPriceChange: r2MonthlyCost(
				standardBytes,
				iaBytes,
				STORAGE_RATES.r2.standardPerGbMonthAfterChange,
			),
			r2MonthlyIfAllStandard: r2MonthlyCost(standardBytes + iaBytes, 0, rate),
			muxMonthly,
			totalMonthly: round2(r2Monthly + muxMonthly),
		},
		mux: { assets, minutes: { "1080p": round2(minutes["1080p"]), "2160p": round2(minutes["2160p"]) } },
		pendingJobs,
		rates: STORAGE_RATES as unknown as Record<string, unknown>,
		generatedAt: now,
	};
}

// GET /storage
storageRoutes.get("/storage", async (c) => {
	return c.json({ storage: await buildStorageReport(c.var.db, c.var.principal, null) });
});

// GET /folders/:folderId/storage
storageRoutes.get("/folders/:folderId/storage", async (c) => {
	const storage = await buildStorageReport(c.var.db, c.var.principal, c.req.param("folderId"));
	if (!storage) apiError(404, "not_found", "Folder not found.");
	return c.json({ storage });
});
