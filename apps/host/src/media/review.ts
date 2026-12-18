import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Pool } from "../db/pool.ts";
import { assertProjectAccess, HostError } from "../db/repository.ts";
import type { LegacyMedia } from "../legacy/service.ts";
import { fingerprint, openContained, privateDirectory } from "./files.ts";
import { FFMPEG_BASE, INPUT_SECURITY, ProcessPool } from "./process.ts";
import { type MediaService, serveFile } from "./service.ts";

export type ReviewMediaOptions = {
	pool: Pool;
	media: MediaService<{ userId: string }>;
	artifactRoot: string;
	thumbnailRoot: string;
};
/** Local review DTO is explicit: never mint fake Mux IDs or credentials. */
export type LocalReviewPlayback = {
	provider: "local";
	src: string;
	thumbnailUrl: string;
	contentType: "video/mp4";
	maxResolution: "1080p" | "2160p";
	expiresAt: number;
};
export function createReviewMedia(options: ReviewMediaOptions): LegacyMedia {
	const thumbnails = new ProcessPool(2, 16);
	async function resolve(userId: string, videoId: string, download = false) {
		if (!videoId || videoId.length > 256) throw new HostError("not_found", "Review video not found", 404);
		const video = (await options.pool.query("SELECT id,project_id,status FROM videos WHERE id=$1", [videoId]))
			.rows[0];
		if (!video) throw new HostError("not_found", "Review video not found", 404);
		const projectId = String(video.project_id);
		await assertProjectAccess(options.pool, userId, projectId, "read");
		if (download) await assertProjectAccess(options.pool, userId, projectId, "download");
		const original = (
			await options.pool.query(
				"SELECT id FROM host_media WHERE video_id=$1 AND project_id=$2 AND kind='original'",
				[videoId, projectId],
			)
		).rows[0];
		if (original) return { projectId, mediaId: String(original.id), artifact: null };
		const artifact = (
			await options.pool.query(
				`SELECT a.id,a.local_path,a.sha256 FROM host_publications p JOIN host_artifacts a ON a.id=p.artifact_id JOIN host_revisions r ON r.id=p.revision_id JOIN host_sequences s ON s.id=r.sequence_id WHERE p.video_id=$1 AND s.project_id=$2 AND a.validation->>'valid'='true' AND a.profile->>'format'='mp4'`,
				[videoId, projectId],
			)
		).rows[0];
		if (!artifact) throw new HostError("not_found", "Verified review media not found", 404);
		return { projectId, mediaId: null, artifact };
	}
	async function verifiedArtifact(artifact: { [key: string]: unknown }) {
		const path = String(artifact.local_path);
		const handle = await openContained(path, [options.artifactRoot]);
		try {
			if ((await fingerprint(handle)) !== artifact.sha256)
				throw new HostError("changed_artifact", "Review artifact changed", 409);
		} finally {
			await handle.close();
		}
		return path;
	}
	return {
		async playback(session, videoId, request) {
			const source = await resolve(session.userId, videoId);
			const url = new URL(request.url);
			if (url.searchParams.get("media") === "1") {
				if (source.mediaId)
					return options.media.playback(session, source.projectId, source.mediaId, request, request.signal);
				if (!source.artifact) throw new HostError("not_found", "Review artifact not found", 404);
				return serveFile(request, await verifiedArtifact(source.artifact), "video/mp4", [
					options.artifactRoot,
				]);
			}
			if (source.mediaId) await options.media.resolve(session, source.projectId, source.mediaId);
			else if (source.artifact) await verifiedArtifact(source.artifact);
			const base = `/api/videos/${encodeURIComponent(videoId)}`;
			const dto: LocalReviewPlayback = {
				provider: "local",
				src: `${base}/playback?media=1`,
				thumbnailUrl: `${base}/thumbnail`,
				contentType: "video/mp4",
				maxResolution: url.searchParams.get("maxResolution") === "2160p" ? "2160p" : "1080p",
				expiresAt: Math.min(session.expiresAt.getTime(), Date.now() + 5 * 60_000),
			};
			return Response.json(dto, { headers: { "Cache-Control": "private, no-store" } });
		},
		async thumbnail(session, videoId, request) {
			const source = await resolve(session.userId, videoId);
			const params = new URL(request.url).searchParams;
			const time = Number(params.get("time") ?? 0);
			const width = Number(params.get("width") ?? 640);
			if (
				!Number.isFinite(time) ||
				time < 0 ||
				time > 21600 ||
				!Number.isInteger(width) ||
				width < 64 ||
				width > 1920
			)
				throw new HostError("invalid_thumbnail", "Invalid thumbnail request", 400);
			if (source.mediaId)
				return options.media.thumbnail(
					session,
					source.projectId,
					source.mediaId,
					time,
					width,
					request.signal,
				);
			if (!source.artifact) throw new HostError("not_found", "Review artifact not found", 404);
			const path = await verifiedArtifact(source.artifact);
			return thumbnails.run(async () => {
				const temporary = await mkdtemp(join(await privateDirectory(options.thumbnailRoot), "review-"));
				try {
					const output = join(temporary, "thumbnail.jpg");
					await options.media.options.run(
						"ffmpeg",
						[
							...FFMPEG_BASE,
							...INPUT_SECURITY,
							"-ss",
							String(time),
							"-i",
							path,
							"-frames:v",
							"1",
							"-vf",
							`scale=${width}:-2`,
							"-threads",
							"1",
							output,
						],
						{ signal: request.signal },
					);
					await assertProjectAccess(options.pool, session.userId, source.projectId, "read");
					return new Response(await readFile(output), {
						headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, no-store" },
					});
				} finally {
					await rm(temporary, { recursive: true, force: true });
				}
			}, request.signal);
		},
		async download(session, videoId, role, request) {
			const source = await resolve(session.userId, videoId, true);
			if ((source.mediaId && role !== "source") || (!source.mediaId && role !== "proxy"))
				throw new HostError("not_found", "File role unavailable", 404);
			if (new URL(request.url).searchParams.get("media") !== "1") {
				const filename = source.mediaId
					? (await options.media.resolve(session, source.projectId, source.mediaId)).filename
					: "review.mp4";
				if (source.artifact) await verifiedArtifact(source.artifact);
				return Response.json(
					{
						url: `/api/videos/${encodeURIComponent(videoId)}/files/${role}/download?media=1`,
						filename,
						expiresAt: Math.min(session.expiresAt.getTime(), Date.now() + 5 * 60_000),
					},
					{ headers: { "Cache-Control": "private, no-store" } },
				);
			}
			if (source.mediaId) {
				if (role !== "source") throw new HostError("not_found", "File role unavailable", 404);
				return options.media.original(session, source.projectId, source.mediaId, request);
			}
			if (role !== "proxy" || !source.artifact)
				throw new HostError("not_found", "File role unavailable", 404);
			const response = await serveFile(request, await verifiedArtifact(source.artifact), "video/mp4", [
				options.artifactRoot,
			]);
			response.headers.set("Content-Disposition", 'attachment; filename="review.mp4"');
			return response;
		},
	};
}
