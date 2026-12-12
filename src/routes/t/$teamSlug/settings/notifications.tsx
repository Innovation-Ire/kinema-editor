import { createFileRoute } from "@tanstack/react-router";
import { NotificationsPage } from "#/components/settings/notifications-page.tsx";

export const Route = createFileRoute("/t/$teamSlug/settings/notifications")({
	component: function NotificationsPageRoute() {
		const { teamSlug } = Route.useParams();
		return <NotificationsPage teamSlug={teamSlug} />;
	},
});
