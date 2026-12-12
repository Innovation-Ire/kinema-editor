import { createFileRoute } from "@tanstack/react-router";
import { StoragePage } from "#/components/settings/storage-page.tsx";

export const Route = createFileRoute("/t/$teamSlug/settings/storage")({
	component: function StoragePageRoute() {
		const { teamSlug } = Route.useParams();
		return <StoragePage teamSlug={teamSlug} />;
	},
});
