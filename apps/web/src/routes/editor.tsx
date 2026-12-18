import { createFileRoute } from "@tanstack/react-router";
import { EditorPage, type EditorSearch } from "#/components/editor/editor-page.tsx";

export const Route = createFileRoute("/editor")({
	validateSearch: (search: Record<string, unknown>): EditorSearch => ({
		sequence: typeof search.sequence === "string" ? search.sequence : undefined,
		revision: typeof search.revision === "string" ? search.revision : undefined,
		comment: typeof search.comment === "string" ? search.comment : undefined,
	}),
	component: function EditorRoute() {
		const search = Route.useSearch();
		const navigate = Route.useNavigate();
		return <EditorPage search={search} onNavigate={(search) => void navigate({ search })} />;
	},
});
