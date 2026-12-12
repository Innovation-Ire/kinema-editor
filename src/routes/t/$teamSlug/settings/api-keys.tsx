import { createFileRoute } from "@tanstack/react-router";
import { ApiKeysPage } from "#/components/developer/api-keys-page.tsx";
import { useWhoAmI } from "#/lib/queries/whoami.ts";

export const Route = createFileRoute("/t/$teamSlug/settings/api-keys")({
	component: ApiKeysRoute,
});

function ApiKeysRoute() {
	const { teamSlug } = Route.useParams();
	/* The team layout has loaded the user before this renders. */
	const me = useWhoAmI().data?.user;
	if (!me) return null;
	return <ApiKeysPage teamSlug={teamSlug} me={me} />;
}
