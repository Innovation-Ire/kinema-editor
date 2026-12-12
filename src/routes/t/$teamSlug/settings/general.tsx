import { createFileRoute } from "@tanstack/react-router";
import { GeneralPage } from "#/components/settings/general-page.tsx";

export const Route = createFileRoute("/t/$teamSlug/settings/general")({
	component: function GeneralPageRoute() {
		const { teamSlug } = Route.useParams();
		return <GeneralPage teamSlug={teamSlug} />;
	},
});
