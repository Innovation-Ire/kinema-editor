import { createFileRoute } from "@tanstack/react-router";
import { WebhooksPage } from "#/components/developer/webhooks-page.tsx";
import { useWhoAmI } from "#/lib/queries/whoami.ts";

export const Route = createFileRoute("/t/$teamSlug/settings/webhooks/")({
	component: WebhooksRoute,
});

function WebhooksRoute() {
	const { teamSlug } = Route.useParams();
	/* The team layout has loaded the user before this renders. */
	const me = useWhoAmI().data?.user;
	if (!me) return null;
	return <WebhooksPage teamSlug={teamSlug} me={me} />;
}
