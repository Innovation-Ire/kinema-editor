import { createFileRoute } from "@tanstack/react-router";
import { ContactSheetPage } from "#/components/contact-sheet/contact-sheet-page.tsx";
import { videoQueryOptions } from "#/lib/queries/video.ts";

/* A video's contact sheet: every shot, or a frame every 20 s
   (components/contact-sheet/contact-sheet-page.tsx). Stream E owns this
   file; the video page (stream B) links here from its Info tab. */
export const Route = createFileRoute("/t/$teamSlug/v/$videoId/shots")({
	loader: ({ context, params }) => {
		void context.queryClient.prefetchQuery(videoQueryOptions(params.videoId));
	},
	component: ShotsRoute,
	staticData: { pageHeader: true },
});

function ShotsRoute() {
	const { teamSlug, videoId } = Route.useParams();
	return <ContactSheetPage key={videoId} teamSlug={teamSlug} videoId={videoId} />;
}
