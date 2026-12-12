import { createFileRoute } from "@tanstack/react-router";
import { CollectionPage } from "#/components/collections/collection-page.tsx";

/* A collection (components/collections/collection-page.tsx). */
export const Route = createFileRoute("/t/$teamSlug/c/$collectionId")({
	component: function CollectionRoute() {
		const { teamSlug, collectionId } = Route.useParams();
		return <CollectionPage teamSlug={teamSlug} collectionId={collectionId} />;
	},
	staticData: { pageHeader: true },
});
