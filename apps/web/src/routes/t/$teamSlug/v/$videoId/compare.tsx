import { createFileRoute } from "@tanstack/react-router";
import { preconnect } from "react-dom";
import type { CompareMode } from "#/components/molecules/player/compare-stage.tsx";
import { ComparePage, type CompareSearch } from "#/components/video/compare-page.tsx";
import { videoQueryOptions } from "#/lib/queries/video.ts";

/* Two versions or looks of a cut, in lockstep (components/video/compare-page.tsx).
   `?a=` and `?b=` pick the sides (B defaults to this video, A to the
   previous version), `?mode=` side, wipe or toggle. */

const MODES: readonly CompareMode[] = ["side", "wipe", "toggle"];

export const Route = createFileRoute("/t/$teamSlug/v/$videoId/compare")({
	validateSearch: (search: Record<string, unknown>): CompareSearch => ({
		a: typeof search.a === "string" && search.a ? search.a : undefined,
		b: typeof search.b === "string" && search.b ? search.b : undefined,
		mode: MODES.includes(search.mode as CompareMode) ? (search.mode as CompareMode) : undefined,
	}),
	loader: ({ context, params }) => {
		for (const host of ["https://stream.mux.com", "https://image.mux.com"])
			preconnect(host, { crossOrigin: "anonymous" });
		void context.queryClient.prefetchQuery(videoQueryOptions(params.videoId));
	},
	component: CompareRoute,
	staticData: { pageHeader: true, sidebar: "rail" },
});

function CompareRoute() {
	const { teamSlug, videoId } = Route.useParams();
	const search = Route.useSearch();
	return <ComparePage teamSlug={teamSlug} videoId={videoId} search={search} />;
}
