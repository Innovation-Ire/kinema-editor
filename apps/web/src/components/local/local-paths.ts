import { teamPath } from "#/components/shell/paths.ts";

/* Where Kinema Desktop's local pages live. Local ids are the local
   Kinema's, never cloud ids, so they get their own routes. */

export function localWorkspacePath(teamSlug: string, workspaceId: string) {
	return `${teamPath(teamSlug)}/local/${encodeURIComponent(workspaceId)}`;
}

/** A local video, optionally at `t` seconds. */
export function localVideoPath(teamSlug: string, videoId: string, t: number | null = null) {
	const path = `${teamPath(teamSlug)}/local/videos/${encodeURIComponent(videoId)}`;
	return t === null ? path : `${path}?t=${Math.round(t * 1000) / 1000}`;
}
