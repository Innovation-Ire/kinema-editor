import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Navigate } from "@tanstack/react-router";
import { EditorAccess } from "#/components/editor/editor-access.tsx";
import { PageError, RoutePending } from "#/components/shell/route-states.tsx";
import { editorSearch, useEditorSession } from "#/lib/queries/editor.ts";
import { whoamiQueryOptions } from "#/lib/queries/whoami.ts";

export const Route = createFileRoute("/editor")({
	validateSearch: editorSearch,
	component: EditorEntry,
});

function EditorEntry() {
	const search = Route.useSearch();
	const session = useEditorSession();
	const me = useQuery({ ...whoamiQueryOptions(), enabled: !!session.data?.user });
	if (session.error) return <PageError error={session.error} onRetry={() => void session.refetch()} />;
	if (!session.data) return <RoutePending />;
	if (!session.data.user) return <EditorAccess session={session.data} />;
	if (me.error) return <PageError error={me.error} onRetry={() => void me.refetch()} />;
	if (!me.data) return <RoutePending />;
	return (
		<Navigate to="/t/$teamSlug/editor" params={{ teamSlug: me.data.team.slug }} search={search} replace />
	);
}
