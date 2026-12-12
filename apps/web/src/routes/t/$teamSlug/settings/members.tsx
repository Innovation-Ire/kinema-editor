import { createFileRoute } from "@tanstack/react-router";
import { MembersPage } from "#/components/settings/members-page.tsx";

export const Route = createFileRoute("/t/$teamSlug/settings/members")({
	component: function MembersPageRoute() {
		const { teamSlug } = Route.useParams();
		return <MembersPage teamSlug={teamSlug} />;
	},
});
