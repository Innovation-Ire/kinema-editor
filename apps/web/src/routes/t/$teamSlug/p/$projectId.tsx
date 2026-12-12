import { createFileRoute } from "@tanstack/react-router";
import { FOLDER_TABS, FolderPage, type FolderTab } from "#/components/folders/folder-page.tsx";
import { folderQueryOptions } from "#/lib/queries/folders.ts";

/* The tab lives in the URL (a link can open Raw); sort and view are
   remembered per device (useViewPreference). */
type ProjectSearch = { tab?: Exclude<FolderTab, "all"> };

export const Route = createFileRoute("/t/$teamSlug/p/$projectId")({
	validateSearch: (search: Record<string, unknown>): ProjectSearch => ({
		tab: search.tab === "cuts" || search.tab === "raw" || search.tab === "photos" ? search.tab : undefined,
	}),
	// Start the fetch with the navigation (and on hover, via preload) without
	// blocking it; the page shows its own skeleton.
	loader: ({ context, params }) => {
		void context.queryClient.prefetchQuery(folderQueryOptions(params.projectId));
	},
	component: ProjectRoute,
	staticData: { pageHeader: true },
});

function ProjectRoute() {
	const { teamSlug, projectId } = Route.useParams();
	const search = Route.useSearch();
	const navigate = Route.useNavigate();
	return (
		<FolderPage
			teamSlug={teamSlug}
			projectId={projectId}
			tab={search.tab ?? "all"}
			onTabChange={(tab) =>
				void navigate({
					search: (prev) => ({ ...prev, tab: tab === "all" || !FOLDER_TABS.includes(tab) ? undefined : tab }),
					replace: true,
				})
			}
		/>
	);
}
