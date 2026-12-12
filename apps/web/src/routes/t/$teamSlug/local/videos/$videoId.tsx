import { createFileRoute } from "@tanstack/react-router";
import { LocalVideoPage } from "#/components/local/local-video-page.tsx";

type LocalVideoSearch = { t?: number };

/* A video in the local Kinema (components/local/local-video-page.tsx).
   `?t=` seeks, as on a cloud video; the presenter navigates here with it. */
export const Route = createFileRoute("/t/$teamSlug/local/videos/$videoId")({
	validateSearch: (search: Record<string, unknown>): LocalVideoSearch => {
		const t = Number(search.t);
		return Number.isFinite(t) && t >= 0 ? { t } : {};
	},
	component: LocalVideoRoute,
	staticData: { pageHeader: true },
});

function LocalVideoRoute() {
	const { teamSlug, videoId } = Route.useParams();
	const { t } = Route.useSearch();
	return <LocalVideoPage key={videoId} teamSlug={teamSlug} videoId={videoId} t={t ?? null} />;
}
