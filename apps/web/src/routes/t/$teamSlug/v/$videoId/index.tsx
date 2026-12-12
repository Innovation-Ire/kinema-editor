import { createFileRoute } from "@tanstack/react-router";
import { preconnect } from "react-dom";
import { loadPlayerSurface } from "#/components/video/player-chunk.ts";
import { VideoPage, type VideoSearch } from "#/components/video/video-page.tsx";
import { commentsQueryOptions } from "#/lib/queries/comments.ts";
import { playbackQueryOptions } from "#/lib/queries/playback.ts";
import { videoQueryOptions } from "#/lib/queries/video.ts";
import { isPhoto } from "#shared/photos.ts";

/* The review page for one video (components/video/video-page.tsx).
   `?t=` (seconds) and `?comment=` (a comment id) deep-link to a moment;
   `?end=` with `?t=` selects that span on the timeline (a search hit's
   span, a shot).

   Start the page and comments together, then warm the stream for ready
   videos. Photos use their signed originals instead. The loader also runs
   on hover and never blocks the page. */

const MUX_HOSTS = ["https://stream.mux.com", "https://image.mux.com"];

export const Route = createFileRoute("/t/$teamSlug/v/$videoId/")({
	validateSearch: (search: Record<string, unknown>): VideoSearch => {
		const seconds = (value: unknown) => {
			const parsed = typeof value === "number" ? value : Number.parseFloat(String(value ?? ""));
			return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
		};
		const t = seconds(search.t);
		const end = seconds(search.end);
		return {
			t,
			end: t !== undefined && end !== undefined && end > t ? end : undefined,
			comment: typeof search.comment === "string" && search.comment ? search.comment : undefined,
		};
	},
	loader: ({ context, params }) => {
		for (const host of MUX_HOSTS) preconnect(host, { crossOrigin: "anonymous" });
		const options = videoQueryOptions(params.videoId);
		void context.queryClient.prefetchQuery(options).then(() => {
			const video = context.queryClient.getQueryData(options.queryKey)?.video;
			if (video?.status === "ready" && !isPhoto(video.codec))
				void context.queryClient.prefetchQuery(playbackQueryOptions(params.videoId, "1080p"));
		});
		void context.queryClient.prefetchQuery(commentsQueryOptions(params.videoId));
		void loadPlayerSurface();
	},
	component: VideoRoute,
	staticData: { pageHeader: true, sidebar: "rail" },
});

function VideoRoute() {
	const { teamSlug, videoId } = Route.useParams();
	const search = Route.useSearch();
	// A version switch is a new page: fresh player, playhead and selection.
	return <VideoPage key={videoId} teamSlug={teamSlug} videoId={videoId} search={search} />;
}
