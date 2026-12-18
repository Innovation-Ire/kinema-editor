import { createFileRoute, notFound } from "@tanstack/react-router";
import { EditorPage } from "#/components/editor/editor-page.tsx";
import { editorSearch } from "#/lib/queries/editor.ts";
import { isStandalone } from "#/lib/standalone.ts";

export const Route = createFileRoute("/t/$teamSlug/editor")({
	beforeLoad: () => {
		if (!isStandalone()) throw notFound();
	},
	validateSearch: editorSearch,
	staticData: { pageHeader: true },
	component: function EditorRoute() {
		const { teamSlug } = Route.useParams();
		const search = Route.useSearch();
		const navigate = Route.useNavigate();
		return (
			<EditorPage teamSlug={teamSlug} search={search} onNavigate={(search) => void navigate({ search })} />
		);
	},
});
