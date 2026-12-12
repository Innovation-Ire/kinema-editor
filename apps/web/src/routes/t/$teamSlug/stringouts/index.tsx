import { createFileRoute } from "@tanstack/react-router";
import { StringoutsPage } from "#/components/stringouts/stringouts-page.tsx";

/* Every stringout (components/stringouts/stringouts-page.tsx). */
export const Route = createFileRoute("/t/$teamSlug/stringouts/")({
	component: StringoutsRoute,
	staticData: { pageHeader: true },
});

function StringoutsRoute() {
	const { teamSlug } = Route.useParams();
	return <StringoutsPage teamSlug={teamSlug} />;
}
