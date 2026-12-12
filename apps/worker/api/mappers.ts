// Row -> contract type shaping, plus the loaders that gather what a Video or
// Comment needs (files, uploader, comment counts, key names, breadcrumbs).
// The DB says project; everything that leaves the Worker says folder.

import { and, asc, desc, eq, inArray, isNotNull, isNull, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { parseAnnotation } from "#shared/annotations.ts";
import { type CameraMetadata, cameraMetadataSchema, sourceTimecodeAt } from "#shared/camera.ts";
import type {
	Breadcrumb,
	Comment,
	CommentAttachment,
	FileRole,
	Folder,
	User,
	UserSummary,
	Video,
	VideoFile,
	VideoSummary,
} from "#shared/contract.ts";
import { formatFullTimecode } from "#shared/timecode.ts";
import type { CommentRow, Db, ProjectRow, UserRow, VideoFileRow, VideoRow } from "../db/client.ts";
import { commentAttachments } from "../db/schema/attachments.ts";
import { apiKeys } from "../db/schema/auth.ts";
import { comments, users, videoFiles, videos } from "../db/schema.ts";
import { loadCommentMentions, mentionsFromStored, storedMentionsQuery } from "../notify/mentions.ts";
import { chunk } from "./access.ts";
import { attachmentsByComment, loadCommentAttachments } from "./attachment-store.ts";
import { etagOf } from "./conventions.ts";
import { folderChainSql } from "./folder-scope.ts";

export type CommentCounts = { total: number; unresolved: number };

const NO_COMMENTS: CommentCounts = { total: 0, unresolved: 0 };

/** Shown when an uploader's row has gone missing; keeps the response well-formed. */
const UNKNOWN_USER: UserSummary = { id: "", name: "Unknown", email: "", avatarUrl: null };

export function toUserSummary(row: UserRow | UserSummary | undefined): UserSummary {
	if (!row) return UNKNOWN_USER;
	return { id: row.id, name: row.name, email: row.email, avatarUrl: row.avatarUrl };
}

export function toUser(row: UserRow): User {
	return { ...toUserSummary(row), role: row.role, createdAt: row.createdAt };
}

/**
 * `visible` is a folder-limited key's folders (visibleProjectIds): a parent
 * outside them reads as null, so the key's own top folders look top-level and
 * never reveal the id of the folder above.
 */
export function toFolder(row: ProjectRow, visible: ReadonlySet<string> | null = null): Folder {
	return {
		id: row.id,
		parentId: row.parentId && visible && !visible.has(row.parentId) ? null : row.parentId,
		name: row.name,
		description: row.description,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
		etag: etagOf(row.updatedAt),
	};
}

export function toVideoFile(row: VideoFileRow | undefined, role: FileRole): VideoFile {
	if (!row) {
		return {
			role,
			status: "missing",
			method: null,
			filename: null,
			contentType: null,
			sizeBytes: null,
			uploadedBytes: null,
			uploadedFraction: null,
			width: null,
			height: null,
			sha256: null,
			importUrl: null,
			error: null,
			uploadId: null,
		};
	}
	const uploading = row.status === "uploading";
	let uploadedBytes: number | null = null;
	let uploadedFraction: number | null = null;
	if (uploading) {
		if (row.method === "multipart" || (row.method === null && row.partCount)) {
			const parts = row.partCount ?? 0;
			uploadedFraction = parts > 0 ? Math.min(1, row.uploadedParts / parts) : null;
			uploadedBytes =
				row.sizeBytes !== null && uploadedFraction !== null
					? Math.round(row.sizeBytes * uploadedFraction)
					: null;
		} else {
			uploadedBytes = row.uploadedBytes ?? 0;
			uploadedFraction =
				row.sizeBytes && row.sizeBytes > 0 ? Math.min(1, uploadedBytes / row.sizeBytes) : null;
		}
	}
	return {
		role,
		status: row.status,
		method: row.method ?? (row.key ? "multipart" : null),
		filename: row.filename,
		contentType: row.contentType,
		sizeBytes: row.sizeBytes,
		uploadedBytes,
		uploadedFraction,
		width: row.width,
		height: row.height,
		sha256: row.sha256,
		importUrl: row.importUrl,
		error: row.error,
		uploadId: uploading ? row.uploadId : null,
		// Storage area.
		storageClass: row.status === "ready" ? row.storageClass : null,
		verifiedAt: row.sha256VerifiedAt,
		verification: row.sha256VerifyResult,
		camera: parseCamera(row.camera),
	};
}

/** A stored camera JSON column, validated; null when absent or unreadable. */
export function parseCamera(value: unknown): CameraMetadata | null {
	if (value == null) return null;
	const parsed = cameraMetadataSchema.safeParse(value);
	return parsed.success ? parsed.data : null;
}

/** `files` may hold rows for other videos; only this video's are used. */
export function toVideo(
	row: VideoRow,
	files: readonly VideoFileRow[],
	uploader: UserRow | UserSummary | undefined,
	counts: CommentCounts = NO_COMMENTS,
): Video {
	const source = files.find((f) => f.videoId === row.id && f.role === "source");
	const proxy = files.find((f) => f.videoId === row.id && f.role === "proxy");
	return {
		id: row.id,
		folderId: row.projectId,
		kind: row.kind,
		title: row.title,
		description: row.description,
		status: row.status,
		workflowStatus: row.workflowStatus,
		...(row.metadata ? { metadata: row.metadata } : {}),
		resolutionTier: row.resolutionTier,
		pendingResolutionTier: row.pendingResolutionTier,
		stackId: row.versionStackId,
		versionNumber: row.versionNumber,
		variant: row.variant,
		picked: row.picked,
		isHead: row.supersededById === null,
		durationSeconds: row.durationSeconds,
		width: row.width,
		height: row.height,
		frameRate: row.frameRate,
		codec: row.codec,
		thumbnailTimeSeconds: row.thumbnailTimeSeconds,
		uploadedBy: toUserSummary(uploader),
		source: toVideoFile(source, "source"),
		proxy: toVideoFile(proxy, "proxy"),
		commentCount: counts.total,
		unresolvedCommentCount: counts.unresolved,
		errorMessage: row.errorMessage,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
		etag: etagOf(row.updatedAt),
	};
}

export function toVideoSummary(video: Video): VideoSummary {
	return {
		id: video.id,
		folderId: video.folderId,
		kind: video.kind,
		title: video.title,
		status: video.status,
		workflowStatus: video.workflowStatus,
		stackId: video.stackId,
		versionNumber: video.versionNumber,
		variant: video.variant,
		durationSeconds: video.durationSeconds,
		unresolvedCommentCount: video.unresolvedCommentCount,
		updatedAt: video.updatedAt,
	};
}

/** What a comment needs from its video. */
export type CommentVideo = Pick<VideoRow, "id" | "versionStackId" | "projectId" | "frameRate">;

export function toComment(
	row: CommentRow,
	video: CommentVideo,
	author: UserRow | UserSummary | undefined,
	keyName: string | null = null,
	mentions: UserSummary[] = [],
	camera: CameraMetadata | null = null,
	attachments: CommentAttachment[] = [],
): Comment {
	const range =
		row.rangeStart !== null && row.rangeEnd !== null ? { start: row.rangeStart, end: row.rangeEnd } : null;
	return {
		id: row.id,
		videoId: row.videoId,
		stackId: video.versionStackId,
		folderId: video.projectId,
		parentId: row.parentId,
		author: {
			...toUserSummary(author),
			via: row.authorKeyId ? { keyId: row.authorKeyId, keyName } : null,
		},
		text: row.text,
		timestampSeconds: row.timestampSeconds,
		timecode: formatFullTimecode(row.timestampSeconds, video.frameRate),
		sourceTimecode: sourceTimecodeAt(camera, row.timestampSeconds, video.frameRate),
		range,
		annotation: row.annotation == null ? null : parseAnnotation(row.annotation),
		resolved: row.resolved,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
		editedAt: row.editedAt,
		etag: etagOf(row.updatedAt),
		mentions,
		attachments,
	};
}

// ---------------------------------------------------------------------------
// Loaders

/** Users by id, for author/uploader summaries. */
export async function loadUsersById(db: Db, ids: readonly string[]): Promise<Map<string, UserRow>> {
	const parts = await Promise.all(
		chunk([...new Set(ids)]).map((part) => db.select().from(users).where(inArray(users.id, part))),
	);
	return new Map(parts.flat().map((row) => [row.id, row]));
}

/** API key names by id (for "via API key" markers). */
export async function loadKeyNames(db: Db, ids: readonly string[]): Promise<Map<string, string>> {
	const unique = [...new Set(ids)];
	const out = new Map<string, string>();
	for (const part of chunk(unique)) {
		const rows = await db
			.select({ id: apiKeys.id, name: apiKeys.name })
			.from(apiKeys)
			.where(inArray(apiKeys.id, part));
		for (const row of rows) out.set(row.id, row.name ?? "");
	}
	return out;
}

/** Comment totals and open top-level threads per video, for `videoId in ids` (or one id as SQL). */
function commentCountsQuery(db: Db, ids: string[] | SQL) {
	return db
		.select({
			videoId: comments.videoId,
			total: sql<number>`count(*)`,
			unresolved: sql<number>`sum(case when ${comments.resolved} or ${comments.parentId} is not null then 0 else 1 end)`,
		})
		.from(comments)
		.where(Array.isArray(ids) ? inArray(comments.videoId, ids) : eq(comments.videoId, ids))
		.groupBy(comments.videoId);
}

type CountRow = { videoId: string; total: number; unresolved: number | null };

function countsMap(rows: readonly CountRow[]): Map<string, CommentCounts> {
	return new Map(
		rows.map((c) => [c.videoId, { total: Number(c.total), unresolved: Number(c.unresolved ?? 0) }]),
	);
}

/**
 * Shape many video rows at once: files, comment counts and uploaders in one
 * D1 round trip (one batch). Keeps order.
 */
export async function hydrateVideos(db: Db, rows: readonly VideoRow[]): Promise<Video[]> {
	if (rows.length === 0) return [];
	const idChunks = chunk([...new Set(rows.map((r) => r.id))]);
	const userChunks = chunk([...new Set(rows.map((r) => r.uploadedById))]);
	const [first, ...rest] = [
		...idChunks.map((part) => db.select().from(videoFiles).where(inArray(videoFiles.videoId, part))),
		...idChunks.map((part) => commentCountsQuery(db, part)),
		...userChunks.map((part) => db.select().from(users).where(inArray(users.id, part))),
	];
	if (!first) return [];
	const results = (await db.batch([first, ...rest])) as unknown[][];
	const n = idChunks.length;
	const files = results.slice(0, n).flat() as VideoFileRow[];
	const counts = countsMap(results.slice(n, 2 * n).flat() as CountRow[]);
	const uploaders = new Map((results.slice(2 * n).flat() as UserRow[]).map((u) => [u.id, u]));
	return rows.map((row) => toVideo(row, files, uploaders.get(row.uploadedById), counts.get(row.id)));
}

/**
 * The hydration queries of hydrateVideos for the videos a subquery selects
 * (e.g. a page query that selects only `videos.id`), so they can go in the
 * same db.batch as the page itself: one round trip for page + shaping.
 * Shape the results with shapeVideoPage.
 */
export function videoHydrationQueries(db: Db, ids: SQLWrapper) {
	return [
		db.select().from(videoFiles).where(inArray(videoFiles.videoId, ids)),
		db
			.select({
				videoId: comments.videoId,
				total: sql<number>`count(*)`,
				unresolved: sql<number>`sum(case when ${comments.resolved} or ${comments.parentId} is not null then 0 else 1 end)`,
			})
			.from(comments)
			.where(inArray(comments.videoId, ids))
			.groupBy(comments.videoId),
		db
			.select()
			.from(users)
			.where(
				inArray(users.id, db.select({ id: videos.uploadedById }).from(videos).where(inArray(videos.id, ids))),
			),
	] as const;
}

/** hydrateVideos' result from videoHydrationQueries' rows. Keeps order. */
export function shapeVideoPage(
	rows: readonly VideoRow[],
	files: readonly VideoFileRow[],
	countRows: readonly CountRow[],
	uploaderRows: readonly UserRow[],
): Video[] {
	const counts = countsMap(countRows);
	const uploaders = new Map(uploaderRows.map((u) => [u.id, u]));
	return rows.map((row) => toVideo(row, files, uploaders.get(row.uploadedById), counts.get(row.id)));
}

/**
 * One video by id, shaped, in a single D1 round trip: the row, its files,
 * comment counts and uploader in one batch. null when there is no such video.
 */
export async function loadVideo(db: Db, id: string): Promise<{ row: VideoRow; video: Video } | null> {
	return videoFromRows(id, await db.batch(loadVideoQueries(db, id)));
}

/** loadVideo's queries, to put in a batch of their own (after writes, they see them). */
export function loadVideoQueries(db: Db, id: string | SQL) {
	return [
		db.select().from(videos).where(eq(videos.id, id)).limit(1),
		db.select().from(videoFiles).where(eq(videoFiles.videoId, id)),
		commentCountsQuery(db, typeof id === "string" ? [id] : id),
		db
			.select()
			.from(users)
			.where(eq(users.id, sql`(select ${videos.uploadedById} from ${videos} where ${videos.id} = ${id})`))
			.limit(1),
	] as const;
}

/** loadVideo's result from loadVideoQueries' rows. */
export function videoFromRows(
	id: string,
	[found, files, countRows, uploader]: QueryRows<ReturnType<typeof loadVideoQueries>>,
): { row: VideoRow; video: Video } | null {
	const row = found[0];
	if (!row) return null;
	return { row, video: toVideo(row, files, uploader[0], countsMap(countRows).get(id)) };
}

export async function hydrateVideo(db: Db, row: VideoRow): Promise<Video> {
	const [video] = await hydrateVideos(db, [row]);
	if (!video) throw new Error("hydrateVideos returned nothing");
	return video;
}

/**
 * Shape comment rows: authors, key names and their videos (stack, folder,
 * frame rate) in a few queries. Pass `videoRows` when the caller has them.
 * Comments whose video is gone are dropped. Keeps order.
 */
export async function hydrateComments(
	db: Db,
	rows: readonly CommentRow[],
	videoRows: readonly CommentVideo[] = [],
): Promise<Comment[]> {
	if (rows.length === 0) return [];
	const byVideo = new Map<string, CommentVideo>(videoRows.map((v) => [v.id, v]));
	const missing = [...new Set(rows.map((r) => r.videoId).filter((id) => !byVideo.has(id)))];
	// Everything below is independent: one round trip, not five.
	const [found, cameras, authors, keyNames, mentions, attachments] = await Promise.all([
		Promise.all(
			chunk(missing).map((part) =>
				db
					.select({
						id: videos.id,
						versionStackId: videos.versionStackId,
						projectId: videos.projectId,
						frameRate: videos.frameRate,
					})
					.from(videos)
					.where(inArray(videos.id, part)),
			),
		),
		loadCameras(db, [...new Set(rows.map((r) => r.videoId))]),
		loadUsersById(
			db,
			rows.map((r) => r.authorId),
		),
		loadKeyNames(
			db,
			rows.flatMap((r) => (r.authorKeyId ? [r.authorKeyId] : [])),
		),
		loadCommentMentions(db, rows),
		loadCommentAttachments(
			db,
			rows.map((r) => r.id),
		),
	]);
	for (const v of found.flat()) byVideo.set(v.id, v);
	return assembleComments(rows, byVideo, { cameras, authors, keyNames, mentions, attachments });
}

type CommentParts = {
	cameras: ReadonlyMap<string, CameraMetadata>;
	authors: ReadonlyMap<string, UserRow>;
	keyNames: ReadonlyMap<string, string>;
	/** One array per row, in the rows' order. */
	mentions: readonly UserSummary[][];
	attachments: ReadonlyMap<string, CommentAttachment[]>;
};

function assembleComments(
	rows: readonly CommentRow[],
	byVideo: ReadonlyMap<string, CommentVideo>,
	parts: CommentParts,
): Comment[] {
	return rows.flatMap((row, i) => {
		const video = byVideo.get(row.videoId);
		if (!video) return [];
		const keyName = row.authorKeyId ? (parts.keyNames.get(row.authorKeyId) ?? null) : null;
		return [
			toComment(
				row,
				video,
				parts.authors.get(row.authorId),
				keyName,
				parts.mentions[i],
				parts.cameras.get(row.videoId) ?? null,
				parts.attachments.get(row.id) ?? [],
			),
		];
	});
}

/**
 * hydrateComments' queries for the comments a subquery of ids selects (a
 * page, its replies), so they can run in the same round trip as the page
 * itself: the comments' authors, key names, cameras, stored mentions and
 * attachments. Await them all, then pass the rows to hydrateLoadedComments.
 * Only for comments already in D1 (authors etc. are found through the rows).
 */
export function commentHydrationQueries(db: Db, ids: SQL) {
	const column = (c: typeof comments.videoId | typeof comments.authorId | typeof comments.authorKeyId) =>
		db.select({ value: c }).from(comments).where(sql`${comments.id} in (${ids})`);
	return [
		db
			.select({ videoId: videoFiles.videoId, role: videoFiles.role, camera: videoFiles.camera })
			.from(videoFiles)
			.where(and(inArray(videoFiles.videoId, column(comments.videoId)), isNotNull(videoFiles.camera))),
		db
			.select()
			.from(users)
			.where(inArray(users.id, column(comments.authorId))),
		db
			.select({ id: apiKeys.id, name: apiKeys.name })
			.from(apiKeys)
			.where(inArray(apiKeys.id, column(comments.authorKeyId))),
		storedMentionsQuery(db, ids),
		db
			.select()
			.from(commentAttachments)
			.where(and(sql`${commentAttachments.commentId} in (${ids})`, eq(commentAttachments.status, "ready")))
			.orderBy(asc(commentAttachments.position), asc(commentAttachments.createdAt)),
	] as const;
}

/** The rows a tuple of queries resolves to, in order (what db.batch returns). */
export type QueryRows<T> = { readonly [K in keyof T]: Awaited<T[K]> };

export type CommentHydrationRows = QueryRows<ReturnType<typeof commentHydrationQueries>>;

/**
 * hydrateComments' result from commentHydrationQueries' rows. `videoRows`
 * must hold every row's video. No D1, unless a comment's mentions were never
 * stored for its current text (then the members, once).
 */
export async function hydrateLoadedComments(
	db: Db,
	rows: readonly CommentRow[],
	videoRows: readonly CommentVideo[],
	[cameraRows, authorRows, keyRows, mentionRows, attachmentRows]: CommentHydrationRows,
): Promise<Comment[]> {
	if (rows.length === 0) return [];
	return assembleComments(rows, new Map(videoRows.map((v) => [v.id, v])), {
		cameras: camerasFromRows(cameraRows),
		authors: new Map(authorRows.map((u) => [u.id, u])),
		keyNames: new Map(keyRows.map((k) => [k.id, k.name ?? ""])),
		mentions: await mentionsFromStored(db, rows, mentionRows),
		attachments: attachmentsByComment(attachmentRows),
	});
}

/** Camera metadata per video from its files' rows: the source's wins over the proxy's. */
function camerasFromRows(
	rows: readonly { videoId: string; role: string; camera: unknown }[],
): Map<string, CameraMetadata> {
	const out = new Map<string, CameraMetadata>();
	// proxy first, so the source's metadata wins.
	for (const row of [...rows].sort((a, b) => (a.role === "source" ? 1 : 0) - (b.role === "source" ? 1 : 0))) {
		const camera = parseCamera(row.camera);
		if (camera) out.set(row.videoId, camera);
	}
	return out;
}

/** Camera metadata per video (its original's, else its review copy's), only for videos that have it. */
export async function loadCameras(db: Db, videoIds: readonly string[]): Promise<Map<string, CameraMetadata>> {
	const rows = (
		await Promise.all(
			chunk(videoIds).map((part) =>
				db
					.select({ videoId: videoFiles.videoId, role: videoFiles.role, camera: videoFiles.camera })
					.from(videoFiles)
					.where(and(inArray(videoFiles.videoId, part), isNotNull(videoFiles.camera))),
			),
		)
	).flat();
	return camerasFromRows(rows);
}

/**
 * Root-to-leaf chain for a folder, the folder itself last, in one query (a
 * recursive CTE up the parents). Tolerates a missing ancestor (returns the
 * partial chain) and stops on a cycle.
 */
export async function loadBreadcrumbs(db: Db, project: ProjectRow): Promise<Breadcrumb[]> {
	if (!project.parentId) return [{ id: project.id, name: project.name }];
	const ancestors = await db.all<{ id: string; name: string }>(folderChainSql(project.parentId));
	// A cycle back to the folder itself ends the chain there, as the walk it replaces did.
	const cut = ancestors.findIndex((a) => a.id === project.id);
	const chain = cut >= 0 ? ancestors.slice(0, cut) : ancestors;
	return [
		...chain.reverse().map((a) => ({ id: a.id, name: a.name })),
		{ id: project.id, name: project.name },
	];
}

/** Breadcrumbs from an in-memory map of a team's folders (for many lookups at once). */
export function breadcrumbsFromMap(byId: ReadonlyMap<string, ProjectRow>, projectId: string): Breadcrumb[] {
	const chain: Breadcrumb[] = [];
	const seen = new Set<string>();
	let current = byId.get(projectId);
	while (current && !seen.has(current.id)) {
		seen.add(current.id);
		chain.push({ id: current.id, name: current.name });
		current = current.parentId ? byId.get(current.parentId) : undefined;
	}
	return chain.reverse();
}

/** Head of every stack in a folder, newest first, at most `limit` rows. */
export async function loadFolderHeads(db: Db, projectId: string, limit: number): Promise<VideoRow[]> {
	return db
		.select()
		.from(videos)
		.where(and(eq(videos.projectId, projectId), isNull(videos.supersededById)))
		.orderBy(desc(videos.createdAt))
		.limit(limit);
}
