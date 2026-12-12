import { createFileRoute } from "@tanstack/react-router";
import { DevelopersPage } from "#/components/developer/developers-page.tsx";

/* Settings → Developers → Reference (the path keeps its old name, so links
   to it from the CLI and docs still land). */
export const Route = createFileRoute("/t/$teamSlug/settings/developers")({
	component: DevelopersRoute,
});

function DevelopersRoute() {
	const { teamSlug } = Route.useParams();
	return <DevelopersPage teamSlug={teamSlug} />;
}
