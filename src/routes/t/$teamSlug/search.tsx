import { createFileRoute } from "@tanstack/react-router";
import { SearchPage, type SearchPageSearch } from "#/components/search/search-page.tsx";
import { SEARCH_TABS, type SearchTab } from "#/components/search/search-results.ts";

/* The search page (components/search/search-page.tsx). Everything that
   decides what shows lives in the URL, so a search is a link: `?q=` the
   words, `?tab=` visual, speech, comments or names (all when absent),
   `?kind=` cut or raw, `?in=` a folder id (it and everything below it). */

export const Route = createFileRoute("/t/$teamSlug/search")({
	validateSearch: (search: Record<string, unknown>): SearchPageSearch => ({
		q: typeof search.q === "string" && search.q ? search.q : undefined,
		tab:
			typeof search.tab === "string" && search.tab !== "all" && SEARCH_TABS.includes(search.tab as SearchTab)
				? (search.tab as SearchTab)
				: undefined,
		kind: search.kind === "cut" || search.kind === "raw" ? search.kind : undefined,
		in: typeof search.in === "string" && search.in ? search.in : undefined,
	}),
	component: SearchRoute,
	staticData: { pageHeader: true },
});

function SearchRoute() {
	const { teamSlug } = Route.useParams();
	const search = Route.useSearch();
	const navigate = Route.useNavigate();
	return (
		<SearchPage
			teamSlug={teamSlug}
			search={search}
			onSearchChange={(patch) => void navigate({ search: (prev) => ({ ...prev, ...patch }), replace: true })}
		/>
	);
}
