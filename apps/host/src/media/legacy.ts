import { MediaError } from "./contracts.ts";
import type { MediaService } from "./service.ts";

type Session = { userId: string };
export type LegacyMediaOptions = {
	media: MediaService<Session>;
	/** Host-owned lookup must constrain the video to the caller's project access. */
	resolve(session: Session, videoId: string): Promise<{ projectId: string; mediaId: string } | null>;
};
/** Original-media review callbacks; rendered revision playback stays with the artifact router. */
export function createLegacyMedia(options: LegacyMediaOptions) {
	async function source(session: Session, videoId: string) {
		if (!videoId || videoId.length > 256) throw new MediaError("invalid_id", "Invalid video identifier.");
		const value = await options.resolve(session, videoId);
		if (!value) throw new MediaError("not_found", "Review media not found.");
		await options.media.options.authorize(session, value.projectId, "read");
		return value;
	}
	return {
		async playback(session: Session, videoId: string, request: Request) {
			const value = await source(session, videoId);
			return options.media.playback(session, value.projectId, value.mediaId, request, request.signal);
		},
		async thumbnail(session: Session, videoId: string, request: Request) {
			const value = await source(session, videoId);
			const params = new URL(request.url).searchParams;
			const time = Number(params.get("time") ?? 0);
			const width = Number(params.get("width") ?? 640);
			if (!Number.isFinite(time) || time < 0 || !Number.isInteger(width) || width < 64 || width > 1920)
				throw new MediaError("invalid_thumbnail", "Invalid thumbnail request.");
			return options.media.thumbnail(session, value.projectId, value.mediaId, time, width, request.signal);
		},
		async download(session: Session, videoId: string, role: string, request: Request) {
			if (role !== "original") throw new MediaError("not_found", "Review file role is unavailable.");
			const value = await source(session, videoId);
			return options.media.original(session, value.projectId, value.mediaId, request);
		},
	};
}
