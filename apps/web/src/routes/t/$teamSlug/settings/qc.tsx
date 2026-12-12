import { createFileRoute } from "@tanstack/react-router";
import { QcPage } from "#/components/settings/qc-page.tsx";

export const Route = createFileRoute("/t/$teamSlug/settings/qc")({
	component: function QcPageRoute() {
		const { teamSlug } = Route.useParams();
		return <QcPage teamSlug={teamSlug} />;
	},
});
