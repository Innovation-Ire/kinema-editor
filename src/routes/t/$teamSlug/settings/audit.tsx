import { createFileRoute } from "@tanstack/react-router";
import { AuditPage } from "#/components/developer/audit-page.tsx";
import type { AuditFilters } from "#/lib/queries/audit.ts";
import { useMembers } from "#/lib/queries/team.ts";
import { useWhoAmI } from "#/lib/queries/whoami.ts";

const text = (value: unknown) => (typeof value === "string" && value.length > 0 ? value : undefined);
const epochMs = (value: unknown) => {
	const number = typeof value === "number" ? value : Number(value);
	return value !== undefined && value !== "" && Number.isInteger(number) && number >= 0 ? number : undefined;
};

export const Route = createFileRoute("/t/$teamSlug/settings/audit")({
	/* The filters live in the address, so a key's row links to its own
	   history and a filtered view can be shared. */
	validateSearch: (search: Record<string, unknown>): AuditFilters => ({
		keyId: text(search.keyId),
		userId: text(search.userId),
		operation: text(search.operation),
		target: text(search.target),
		since: epochMs(search.since),
		until: epochMs(search.until),
	}),
	component: AuditRoute,
});

function AuditRoute() {
	const { teamSlug } = Route.useParams();
	const filters = Route.useSearch();
	const navigate = Route.useNavigate();
	/* The team layout has loaded the user before this renders. */
	const me = useWhoAmI().data?.user;
	const members = useMembers().data?.data;
	if (!me) return null;
	return (
		<AuditPage
			teamSlug={teamSlug}
			me={me}
			members={members ?? []}
			filters={filters}
			onFiltersChange={(next) => void navigate({ search: next, replace: true })}
		/>
	);
}
