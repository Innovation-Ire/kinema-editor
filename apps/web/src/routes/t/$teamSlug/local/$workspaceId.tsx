import { createFileRoute } from "@tanstack/react-router";
import { LocalWorkspacePage } from "#/components/local/local-workspace-page.tsx";

/* A folder on this Mac that Kinema Desktop watches
   (components/local/local-workspace-page.tsx). Desktop only: in a browser
   the page says so. */
export const Route = createFileRoute("/t/$teamSlug/local/$workspaceId")({
	component: LocalWorkspaceRoute,
	staticData: { pageHeader: true },
});

function LocalWorkspaceRoute() {
	const { teamSlug, workspaceId } = Route.useParams();
	return <LocalWorkspacePage key={workspaceId} teamSlug={teamSlug} workspaceId={workspaceId} />;
}
