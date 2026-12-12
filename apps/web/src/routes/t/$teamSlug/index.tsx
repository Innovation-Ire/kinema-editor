import { createFileRoute } from "@tanstack/react-router";
import { HomePage } from "#/components/home/home-page.tsx";
import { useTeam } from "#/lib/queries/team.ts";
import { useWhoAmI } from "#/lib/queries/whoami.ts";
import { useDocumentTitle } from "#/lib/use-document-title.ts";

export const Route = createFileRoute("/t/$teamSlug/")({
	component: TeamHome,
	staticData: { pageHeader: true },
});

function TeamHome() {
	useDocumentTitle("Home");
	const { teamSlug } = Route.useParams();
	/* The layout has both loaded before this renders. */
	const team = useTeam().data?.team;
	const me = useWhoAmI().data?.user;
	if (!team || !me) return null;
	return <HomePage teamName={team.name} teamSlug={teamSlug} canEdit={me.role !== "viewer"} />;
}
