/* Paths to the folder and video pages. Those routes belong to other
   screens; links to them are built here so the shapes live in one place. */

export function teamPath(teamSlug: string) {
	return `/t/${encodeURIComponent(teamSlug)}`;
}

export function settingsPath(teamSlug: string): string {
	return `${teamPath(teamSlug)}/settings`;
}

export function selectsPath(teamSlug: string) {
	return `${teamPath(teamSlug)}/selects`;
}

export function stringoutsPath(teamSlug: string, stringoutId?: string) {
	const base = `${teamPath(teamSlug)}/stringouts`;
	return stringoutId ? `${base}/${encodeURIComponent(stringoutId)}` : base;
}

export function projectPath(teamSlug: string, projectId: string) {
	return `${teamPath(teamSlug)}/p/${encodeURIComponent(projectId)}`;
}

export function videoPath(teamSlug: string, videoId: string) {
	return `${teamPath(teamSlug)}/v/${encodeURIComponent(videoId)}`;
}

/* The folder a pathname shows, if any. */
export function projectIdFromPath(pathname: string) {
	const match = /^\/t\/[^/]+\/p\/([^/]+)/.exec(pathname);
	return match?.[1] ? decodeURIComponent(match[1]) : null;
}
