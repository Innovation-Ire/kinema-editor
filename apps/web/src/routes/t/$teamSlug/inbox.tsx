import { createFileRoute } from "@tanstack/react-router";
import { InboxPage } from "#/components/inbox/inbox-page.tsx";
import { INBOX_TABS, type InboxSearch, type InboxTab } from "#/components/inbox/inbox-tabs.ts";

/* The notifications inbox (components/inbox/inbox-page.tsx). `?tab=`
   mentions, replies or status (all when absent); `?unread=1` hides read
   ones. */

export const Route = createFileRoute("/t/$teamSlug/inbox")({
	validateSearch: (search: Record<string, unknown>): InboxSearch => ({
		tab:
			typeof search.tab === "string" && search.tab !== "all" && INBOX_TABS.includes(search.tab as InboxTab)
				? (search.tab as InboxTab)
				: undefined,
		unread: search.unread === true || search.unread === 1 || search.unread === "1" ? true : undefined,
	}),
	component: InboxRoute,
	staticData: { pageHeader: true },
});

function InboxRoute() {
	const { teamSlug } = Route.useParams();
	const search = Route.useSearch();
	const navigate = Route.useNavigate();
	return (
		<InboxPage
			teamSlug={teamSlug}
			search={search}
			onSearchChange={(patch) => void navigate({ search: (prev) => ({ ...prev, ...patch }), replace: true })}
		/>
	);
}
