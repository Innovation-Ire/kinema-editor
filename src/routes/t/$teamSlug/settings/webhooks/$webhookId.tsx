import { createFileRoute } from "@tanstack/react-router";
import { WebhookDetailPage } from "#/components/developer/webhook-detail-page.tsx";

export const Route = createFileRoute("/t/$teamSlug/settings/webhooks/$webhookId")({
	component: WebhookRoute,
});

/* The page sets its own tab title once the webhook is known. */
function WebhookRoute() {
	const { teamSlug, webhookId } = Route.useParams();
	return <WebhookDetailPage teamSlug={teamSlug} webhookId={webhookId} />;
}
